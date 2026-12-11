# Literoute / LiteGate — Gateway Assessment (L00)

Date: 2026-12-11  
Baseline Checkout SHA: `9ee06e7c3b4277e1385d14befd9ee1578106cf3b`  
Scope: Read-only inventory and capability verification (no behavioral changes).

---

## 1. Repository Identity, Origin, Runtime & License

| Field | Verified Value | Source Evidence |
|---|---|---|
| Repository / Product Identity | **LiteGate — Free LLM API Gateway** (custom TypeScript/Node.js AI gateway + React control plane SPA; **NOT** Python LiteLLM Proxy) | `metadata.json:1-6`, `server.ts`, `src/gateway/*` |
| Package Name & Version | `"name": "react-example"`, `"version": "0.0.0"`, `"private": true`, `"type": "module"` | `package.json:1-5` |
| Origin / Framework | Custom Express 4 + Vite 8 + React 19 SPA with OpenAI/Anthropic proxy routes and LiteLLM YAML export generator | `package.json:14-36`, `server.ts:1-65`, `src/gateway/engine.ts:760-830` |
| License | **Unlicensed / Private** (`"private": true`, no `"license"` field in `package.json`, no `LICENSE` file in root). No third-party gateway license (e.g., LiteLLM Enterprise / AGPL) applies. | `package.json:1-5`, root directory listing |
| Runtime & Tooling | Node.js `v22.23.5`, npm `10.9.9`, `tsx 4.21.0`, `typescript 7.0.2`, `express 4.21.2`, `@google/genai ^3.9.0`, `vite 8.3.0`, `react 19.0.1` | `node -v`, `npm -v`, `package.json:14-36`, `bun.lock` |
| Container Base Image (Current) | Root `Dockerfile` uses unpinned `FROM node:22-alpine` and unpinned `npm install -g tsx` (drift vs `engine.ts` generator: root `Dockerfile` still exposes port `3000` only, while `engine.ts` generates `18430` + `18440`). | `Dockerfile:2,14,18,27`, `docker-compose.yml:9,14,36` |
| Migration Plan Path Note | Attached plan file is located at `doc/MIGRATION_PLAN.md` (singular `doc/`). | `doc/MIGRATION_PLAN.md` |

---

## 2. Capability Matrix (Source-Verified)

| Required Capability | Native Support | Installed-Version Evidence | Configuration | Missing Code | Test | License Restriction |
|---|---|---|---|---|---|---|
| **Chat (`POST /v1/chat/completions`)** | Partial | `server.ts:1401-1428` accepts `model`, `messages` (string content only), `max_tokens`, `temperature`, `stream`; dispatches via `executeUnifiedCompletion` (`server.ts:719-1311`). | Model aliases in `src/gateway/catalog.ts:1058-1169`; body limit `12mb` in `server.ts:1476`. | Rejecting request-supplied upstream override fields (`base_url`, `api_key`); `max_completion_tokens` normalization; non-string tool/assistant messages; explicit multimodal rejection (`400`). | Existing unit tests cover pure routing/rate-limit helpers (`src/gateway/engine.test.ts`); no end-to-end HTTP fake-provider chat suite yet. | None (private repo) |
| **Streaming (SSE)** | Simulated / Buffered Only | `sendOpenAISseCompletion` (`server.ts:660-717`) awaits a full non-streaming upstream JSON response, then slices text into 48-char synthetic SSE chunks. | `stream: true` on `POST /v1/chat/completions`. | Real upstream SSE passthrough (`stream: true` upstream), true `TextDecoder(..., { stream: true })` UTF-8 chunk boundary preservation, backpressure/drain handling, malformed mid-stream handling without replay, tool-call delta streaming, TTFT tracking. | None for SSE framing, UTF-8 chunking, slow reader, or partial-stream failure. | None |
| **Cancellation Propagation** | Missing | `callSingleOpenAIEndpoint` (`server.ts:510-511`) creates an `AbortController` solely for `timeoutMs`; client `req.on('close')` is not hooked to abort upstream fetch. | `router.timeoutMs` (default `25000`). | Wire downstream `req`/`res` close/abort to upstream `AbortController`; record `cancelled` and `residualBillingPossible` metadata in logs. | None. | None |
| **Model Aliases & Filtering** | Partial | `selectCandidateChain` (`src/gateway/engine.ts:535-705`) resolves aliases and checks `allowedAliases` in `checkKeyRateLimitAndBudget` (`engine.ts:740-752`). `GET /v1/models` (`server.ts:1387-1398`) is **unauthenticated** and returns all aliases. | `DEFAULT_MODEL_GROUPS` in `catalog.ts`; `virtualKeys[].allowedAliases`. | Authenticate `GET /v1/models` and filter output to caller's permitted aliases; block raw `provider/model` bypass when alias-only policy is active; define `terminal-assistant` and `research-assistant` with explicit capability policies. | `engine.test.ts:172-217` tests `selectCandidateChain` and `allowedAliases` in unit tests only. | None |
| **Per-App Keys (Non-Admin)** | Partial | SHA-256 hashed virtual keys in `server.ts:79-81,391-403,2234-2304`. Built-in `vk-local-dev` exposes hardcoded plaintext `DEMO_LOCAL_KEY` (`catalog.ts:1196`). | `data/gateway-store.json` (`virtualKeys[]`). | Dedicated non-admin keys for Terminal & StratLab (staging + production); per-key `maxOutputTokens`, `maxConcurrentRequests`, `expiresAt`, overlap rotation (`rotate`), immediate revocation (`revoke`), disabling `DEMO_LOCAL_KEY` in staging/prod. | `engine.test.ts:195-217` (unit only; no rotation/revocation/expiry tests). | None |
| **User Attribution** | Missing | No handling of `X-App-User-Id` or stripping of untrusted client headers (`X-User-Id`, `X-Forwarded-User`, etc.). | None. | Discard/strip all untrusted client identity headers; accept backend-asserted user ID only from authorized app keys; namespace as `${appId}:${env}:${userId}` and never forward raw client identity headers upstream. | None. | None |
| **Quotas & Spend** | Partial | `checkKeyRateLimitAndBudget` (`engine.ts:717-814`) checks 60s sliding RPM/TPM and daily/monthly USD budget; `calculateRequestCost` (`engine.ts:816-830`). | Per-key `rpmLimit`, `tpmLimit`, `dailyBudgetUsd`, `monthlyBudgetUsd`, `hardBudgetCap`. | **Concurrency race**: check occurs before `await` upstream, while `recentWindow.push` occurs after completion (`server.ts:1101`) — parallel requests bypass RPM/TPM! Also lacks per-key concurrency cap and atomic in-flight reservation. | `engine.test.ts:195-217` (sequential unit test only; no concurrency race test). | None |
| **Readiness / Liveness** | Partial | `GET /health` (`server.ts:1372-1385`) returns static JSON without calling upstream models. | Mounted on both main and external proxy ports. | Split `/health/live` (liveness) and `/health/ready` (config/store/listener readiness + `503` while draining) with zero paid model calls. | Manual live curl only. | None |
| **Tools / Function Calling** | Missing | `server.ts:1402-1427` ignores `tools` and `tool_choice`; `callSingleOpenAIEndpoint` (`server.ts:517-522`) omits them and reads only `choices[0].message.content`. | None. | Pass `tools` / `tool_choice` & tool-role messages; preserve `tool_calls` in non-stream and delta chunks in SSE; reject (`400`) or filter fallbacks so tool-requiring calls never drop to non-tool models. | None. | None |
| **Structured Output (`response_format`)** | Missing | Silently dropped in `server.ts:1402-1427` and `server.ts:517-522`. | None. | Validate and forward `response_format` (`json_object` / `json_schema`); enforce capability-preserving fallback filtering; return explicit `400 unsupported_capability` if no eligible target supports structured output. | None. | None |

---

## 3. Security, Auth, Secrets, Retries, Logging & State Audit

### 3.1 Current Auth & Admin Exposure
- **Admin Plane Unauthenticated**: All `/api/gateway/*` endpoints (`GET /overview`, `GET /stream`, `POST/DELETE /providers/:id/secrets`, `POST /providers`, `PUT /router`, `POST/PATCH/DELETE /keys`, `GET /export`) have **no authentication middleware** (`server.ts:1816-2375`).
- **Partial Port Separation**: The dedicated external proxy listener (`0.0.0.0:18440`) exposes only `/v1/*` and `/health` and returns `404` for `/api/gateway/*` (`server.ts:1478-1485`). However, the main port (`PORT`, default `3000`) currently serves **both** `/v1/*` inference and unauthenticated `/api/gateway/*` admin routes.
- **Demo Key Exposure**: `DEMO_LOCAL_KEY` (`lgw_local_dev_000000000000000000000000`) is seeded in `src/gateway/catalog.ts:1196` and returned in `GET /api/gateway/overview`.
- **Trusted Proxies**: `app.set('trust proxy', ...)` is not explicitly configured.

### 3.2 Secret Handling & Consumers
- **Provider Secrets**:
  - `GEMINI_API_KEY`: Server `process.env` only (`server.ts:410`), blocked from UI vault (`server.ts:1851`).
  - Other 28 providers: Server `process.env` (`envVarName`) OR AES-256-GCM encrypted `data/provider-vault.enc.json` (`src/gateway/vault.ts`), encrypted with `GATEWAY_VAULT_KEY` or auto-generated `data/.vault.key` (`0o600`).
  - **Gap**: `data/` is **not** listed in `.gitignore` (risk of committing `.vault.key` or runtime store). No `GATEWAY_SECRETS_FILE` container secret-file loader, no explicit secret redaction sanitizer on error messages/logs, and no flag to disable UI secret vault in locked-down staging/production.
- **Current Consumers**: No external repositories (`Terminal` or `StratLab`) are present in this checkout. Current consumers are the embedded Web GUI (`src/App.tsx`, `src/lib/api.ts`) and seeded virtual keys (`vk-local-dev`, `vk-ide-copilot`, `vk-ci-eval`).

### 3.3 Upstream Destinations, Retries & Timeouts
- **Upstream Destinations**: `validateProviderUrl` (`src/gateway/engine.ts:29-89`) blocks non-HTTPS, loopback, RFC1918, and link-local metadata IPs for custom providers. However, incoming `/v1/chat/completions` payloads are not explicitly rejected if a caller passes unexpected override fields (`base_url`, `api_base`, `api_key`), and admin `POST /api/gateway/providers` is open without lock flag.
- **Retries**: `router.maxRetriesPerProvider` and `router.retryBackoffMs` exist in config (`catalog.ts:1174-1175`) but are **not executed** in `server.ts` (only single-attempt sequential failover across candidates, with no exponential backoff/jitter and no shared total request deadline).
- **Graceful Shutdown**: No `SIGTERM`/`SIGINT` handler to stop intake, flip readiness to `503`, drain in-flight connections, and persist state before exit.

### 3.4 Prompt Logging & Caching Privacy
- **Raw Prompt Logging Currently ON by Default**: `server.ts:796,1155-1156` records up to 16 messages (4,000 chars each) and response previews into `data/gateway-store.json` and exposes them via `GET /api/gateway/overview`. This violates the target privacy rule (metadata-only by default; raw prompt logging opt-in only).
- **Shared Semantic Cache Currently ON by Default**: `DEFAULT_ROUTER_SETTINGS.enableSemanticCache = true` (`catalog.ts:1184`) caches completions globally by `(alias, messages, temperature)` without tenant/user/privacy-class isolation. Must be disabled for private trading aliases (`terminal-assistant`, `research-assistant`).

### 3.5 Persistence & State
- **Storage Engine**: Local JSON flat files in `GATEWAY_DATA_DIR` (`./data` default): `gateway-store.json`, `provider-vault.enc.json`, `.vault.key`, `litellm_config.yaml`. Writes use temp file + atomic `fs.renameSync` (`server.ts:215-217`, `vault.ts:112-114`).
- **Database Exposure**: No SQL/NoSQL database daemon is run or exposed on any port (private container volume only).
- **Backup/Restore**: No backup/restore command, checksum verification, or schema version field exists yet.

---

## 4. Verified Staging Start & Test Commands

Actual commands verified in this checkout:

```bash
# 1. Run unit test suite (no external/paid calls)
npx --yes tsx --test src/gateway/engine.test.ts

# 2. Typecheck and build production frontend bundle
npm run lint
npm run build

# 3. Start staging gateway in production mode on uncommon ports (isolated temp/staging data dir)
NODE_ENV=production \
PORT=18430 \
PROXY_PORT=18440 \
PROXY_PORT_ENABLED=true \
GATEWAY_DATA_DIR=./data-staging \
npx tsx server.ts
```

---

## 5. Recommendation (Configure vs. Build)

**Recommendation: Harden and extend this existing custom TypeScript/Express gateway (do NOT swap in Python LiteLLM).**

**Evidence-backed rationale:**
1. This repository is already a working, self-contained TypeScript/Express gateway with zero external database dependency (avoiding LiteLLM's mandatory PostgreSQL setup and enterprise/paid feature splits for RBAC/team controls).
2. Dual-port isolation (`PORT` vs `PROXY_PORT`), SHA-256 virtual keys, SSRF URL validation, circuit breakers, and strict CORS allowlisting are already implemented and unit-tested (`13/13` passing).
3. The remaining gaps—admin bearer authentication, strict upstream locking, `/health/live` & `/health/ready`, backup/restore, atomic concurrency/quota reservation, backend-only user attribution, capability-preserving `terminal-assistant`/`research-assistant` fallbacks, real upstream SSE streaming + UTF-8/tool-call deltas + cancellation, and a published OpenAPI + typed client—are bounded, well-specified backend modules that can be delivered cleanly across stages **L01**, **L02**, and **L03** with full fake-provider integration tests.
