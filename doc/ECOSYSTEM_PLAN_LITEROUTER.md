# Ecosystem Development Plan — Literouter (AI Gateway)

> **Target Repository:** `g:\My Drive\project\Literouter`  
> **Role in Ecosystem:** Sole AI Gateway & Cost/Quota Control Plane for **Terminal (Wickline)** and **StratLab-Pro** (OmniRoute is retired).  
> **Contract Reference:** `doc/ECOSYSTEM_CONTRACTS.md` (`v1.0.0`). **Do not modify `doc/ECOSYSTEM_CONTRACTS.md`.** If you find a gap, record it in `doc/CONTRACT_CHANGE_REQUEST.md` and keep implementing the contract as written.

---

## 0. Pre-Flight & Isolated Agent Rules

1. **Commit or stash uncommitted changes first:** `git status` currently shows modified `package.json` and untracked `package-lock.json`. Clean/commit them before starting.
2. **Re-verify audit line numbers** against current `HEAD` before editing.
3. **You cannot see or reach `terminal`, `StratLab-Pro`, or `ecosystem-shell`.** Copy fixtures from `doc/ECOSYSTEM_CONTRACTS.md` §10 into `test/fixtures/ecosystem/` and write provider contract tests verifying `/v1/models`, `/v1/chat/completions`, `X-App-User-Id`, `X-Request-Id`, and every error code in §5 (`400`, `401`, `402`, `403`, `413`, `429`, `502`, `503`, `504`).
4. **Topology & Security Boundary:**
   - Inference `:18440` is internal service-to-service only (never browser-direct).
   - Admin `:18430` stays **loopback/VPN-only** and is **never** proxied by `ecosystem-shell`.
   - Keep **TypeScript/Node.js** (no Rust rewrite; current bottlenecks are sync disk I/O, vault decryption on `scrubText()`, and full-state SSE broadcasts; Rust only if >2,000 concurrent SSE streams).
   - **Defer `/v1/embeddings`** to v1.1 (no consumer in v1.0).

---

## 1. Verified Audit Findings to Fix

1. **Admin UI Locked Out (`REQUIRE_ADMIN_AUTH=true`):** `src/lib/api.ts` omits `Authorization: Bearer <adminToken>`, `EventSource('/api/gateway/stream')` cannot send auth headers, and `runLiveChatCompletion` (`src/App.tsx:109`) calls `/v1/*` on `:18430` where `DISABLE_INFERENCE_ON_ADMIN_PORT=true` returns `404`.
2. **Contract Drift & Config-Driven Model IDs:**
   - Only `terminal-assistant` and `research-assistant` exist in `src/gateway/catalog.ts:1110-1198`; add `terminal-fast`, `terminal-deep`, `strategy-drafter`, and `fast-research` (all `privacyClass: 'private-no-cache'`, `strictTargets: true`).
   - **Do NOT hardcode replacement upstream model IDs** in `catalog.ts` (remove fictional `gemini-4-hydrogen`). Load target upstream model IDs from config/env and validate them against provider model lists at startup (logging warnings on invalid/deprecated IDs).
   - Standardize attribution on `X-App-User-Id` and echo/log `X-Request-Id` (`ECOSYSTEM_CONTRACTS.md` §3).
3. **Gemini Capability Lie:** `dispatchToGemini` (`server-runtime.ts:800-847`) drops `tools`, `toolChoice`, `responseFormat`, `maxTokens`, `temperature`, `signal`, and streams synthetically (`2571-2580`) while `catalog.ts` claims full support. Either implement full forwarding + real SSE + abort signal, or set capability flags accurately to `false`.
4. **Sync Disk I/O & Vault Rotation Corruption:**
   - `persistGatewayState()` (`server-runtime.ts:288-306`) runs `fs.writeFileSync` + `renameSync` twice per request; `vault.ts:218` sync-writes per vault call.
   - `collectKnownSecrets()` (`server-runtime.ts:210-234`) calls mutating `vault.getRotatedSecrets()` on every `scrubText()`, burning AES-256-GCM CPU and corrupting round-robin cursors.
5. **Broken Counters & Rollovers:** `provider.requestsLastMinute` (`engine.ts:336`) never decays; `virtualKey.dailyCostUsd` and `monthlyCostUsd` never auto-reset on UTC day/month rollover; `trafficHistory` (`server-runtime.ts:602-613`) piles everything into `"Now"`.
6. **Security & State Leaks:**
   - SSRF DNS rebinding (`engine.ts:29-89` checks URL text only, no resolved-IP check).
   - `buildSemanticCacheKey` (`engine.ts:190-205`, `server-runtime.ts:1988`) omits `virtualKey.id`/`appId`/`attributedUser`.
   - `SseFrameParser.buffer` (`streaming.ts:15`) and `LiterouteClient` (`packages/literoute-client/index.ts:236`) unbounded; `LiterouteClient:244` CRLF split-chunk bug.
   - `idempotencyCache` unbounded & skips payload hash (`1844-1858,2556-2562`); `activeConnections` keyed by caller `X-Request-Id` instead of `gatewayRequestId` (`2159,2787`).
   - `vault.ts:83` uses raw SHA-256 instead of `scryptSync` KDF & omits `0o700` dir mode; `createInitialGatewayState()` (`catalog.ts:1610-1621`) seeds fake demo logs.
7. **Contract & Tooling Bugs:** Missing `error.code` on `402`/`429`/`503`; `504` downgraded to `503`; partial-stream failure logs `503` vs `502`; multimodal `content` array coerced to `""` (`2945`); `max_completion_tokens` ignored (`2931,2955`); `/v1/messages` hardcodes `stream: false` (`2975`); `scripts/issue-app-keys.ts:179` broken on Windows; `package.json:11` `"start"` broken without `tsx`; unused `motion`/`autoprefixer`; generic `"name": "react-example"`.

---

## 2. Phased Roadmap & Acceptance Criteria

### Phase P0 — Contract, Security & Critical Bug Fixes
- **Deliverables:**
  - `src/gateway/catalog.ts`: Add all 6 canonical aliases, config-driven upstream model IDs with startup validation, remove fake demo log seeding.
  - `src/gateway/server-runtime.ts`: Fix `dispatchToGemini`, read-only in-memory secret cache for `collectKnownSecrets()`, `error.code` on all §5 errors, preserve `504`, `502` on partial-stream failure, `max_completion_tokens`, `400 unsupported_content` on unsupported multimodal arrays, `activeConnections` keyed by `gatewayRequestId`, bounded `idempotencyCache` with payload hash, `"contractVersion": "1.0.0"` on `/health/ready` & `/health`.
  - `src/gateway/engine.ts`, `quota.ts`, `vault.ts`, `streaming.ts`, `packages/literoute-client/index.ts`, `scripts/issue-app-keys.ts`, `package.json`: Resolved-IP SSRF check, tenant-scoped cache key, 60s `requestsLastMinute` decay, UTC day/month rollover, `scryptSync` + `0o700`, 1 MB SSE buffer cap + CRLF fix, Windows script fix.
- **Done When:**
  - `npm run lint` and `npm test` pass, including new contract tests for all 6 aliases, `X-App-User-Id`, `X-Request-Id`, UTC rollover, DNS SSRF rejection, and every §5 error code.
  - `npx tsx scripts/issue-app-keys.ts --help` runs cleanly on Windows.

### Phase P1 — SQLite WAL Persistence & Runtime Performance
- **Deliverables:** `src/gateway/db.ts` (SQLite WAL `gateway.db` for logs, audit/security events, spend ledgers, per-user rate windows); replace per-request `fs.writeFileSync` JSON/YAML writes; move `litellm_config.yaml` export to on-demand `/api/gateway/export`; delta SSE broadcasts; rotating `trafficHistory` buckets.
- **Done When:**
  - Restarting Literouter preserves logs, audit events, virtual key spend, and rate windows.
  - Zero `fs.writeFileSync` calls occur on the `/v1/chat/completions` hot path.

### Phase P2 — Observability & Push Alerting
- **Deliverables:** Real SSE streaming for `/v1/messages`, `GET /metrics` (Prometheus), push webhook delivery (Slack/Discord/generic) for `evaluateGatewayAlerts()`, per-user & per-alias spend rollups.
- **Done When:**
  - `/metrics` exports request count, latency histogram, error codes, and spend; webhook alert test fires on simulated budget/circuit-breaker trip.

### Phase P3 — Admin Web + Mobile UI Overhaul & CI
- **Deliverables:**
  - Fix Admin auth session flow (`Authorization: Bearer` + fetch-based SSE stream + disable browser `/v1/*` test when `DISABLE_INFERENCE_ON_ADMIN_PORT=true`).
  - Wire `src/lib/api.ts` & UI to L02 key policies/rotation/revocation and L04 observability/alerts/audit/log-purge; fix `499` badge, real provider cost, and 2 MB limit copy.
  - Apply `--eco-*` design tokens (`ECOSYSTEM_CONTRACTS.md` §7A), self-hosted Inter font (remove Google Fonts in `index.html:12-17`), `manifest.webmanifest`, `>=44×44 px` touch targets, responsive tap-enabled `TrafficChart.tsx`, mobile card views, Playwright `375×812` tests, and `.github/workflows/ci.yml`.
- **Done When:**
  - Admin UI works end-to-end with `REQUIRE_ADMIN_AUTH=true` & `DISABLE_INFERENCE_ON_ADMIN_PORT=true`.
  - Playwright `375×812`, `768×1024`, and `1280×800` tests + `npm run build` pass in CI.

---

## 3. Cross-Repo Milestone Schedule
| Milestone | Focus | Owner |
| :--- | :--- | :--- |
| **M0** | Contracts frozen (`ECOSYSTEM_CONTRACTS.md` v1.0.0) + pre-flight cleanups | All 4 |
| **M1** | **Literouter P0** (6 aliases, `X-App-User-Id`, error codes) + Shell P0 | Literouter, Shell |
| **M2** | Terminal P0/P1 + StratLab P0/P1 | Terminal, StratLab |
| **M3** | Terminal P2c Paper OMS ↔ StratLab `/api/journal/fills` | Terminal, StratLab |
| **M4** | **Literouter P3** Mobile/PWA + CI green across all 4 repos | All 4 |
| **M5** | Owner runs `docker-compose.ecosystem.yml` + `smoke-ecosystem.mjs` | Owner |
