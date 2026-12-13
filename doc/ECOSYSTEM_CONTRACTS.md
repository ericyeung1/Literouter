# Ecosystem Contracts — v1.0.0

> **Contract version:** `1.0.0` · **Date:** 2026-12-13  
> An identical copy of this file is placed in all four repositories (`ecosystem-shell`, `terminal`, `StratLab-Pro`, `Literouter`).

## 0. Rules for every implementing agent (read first)

1. **You cannot see the other repositories and you cannot reach the other services.** This file is the only source of truth for anything that crosses a repository boundary. Do not guess partner behaviour beyond what is written here.
2. **Do not change this file.** If you believe a contract is wrong or incomplete, create `docs/CONTRACT_CHANGE_REQUEST.md` in your own repo describing the problem and your proposed change, then **keep implementing the contract exactly as written**. The owner reconciles change requests.
3. **Test against fixtures, not partners.** Every repo must copy the example payloads in §10 into `test/fixtures/ecosystem/` and:
   - **Providers** (you serve an endpoint): add a contract test proving your response validates against the schema and matches the example shape.
   - **Consumers** (you call an endpoint): add a local mock server that replays the fixtures, and test your client against it (success, every listed error code, timeout, malformed body).
4. **Every cross-app feature ships behind an env flag that defaults to OFF** (listed per feature). With the flag off, the app must behave exactly as it does today. This lets each repo merge independently.
5. **Fail soft.** If a partner is unreachable or returns an error, show a clear "unavailable" state and keep the rest of the app working. Never crash, never block page load on a partner call.
6. Every app's `GET /api/health` must include `"contractVersion": "1.0.0"`.

---

## 1. Services, URLs & ownership

| Service | Repo | Local dev URL | Production (example) | Reachable from browser? |
| :--- | :--- | :--- | :--- | :--- |
| **Shell** (portal, login, app switcher) | `ecosystem-shell` | `http://localhost:8088` | `https://app.example.com` | Yes |
| **Terminal** (live charts, data, alerts, paper OMS, live Smart Money) | `terminal` | `http://localhost:5173` | `https://terminal.example.com` | Yes |
| **StratLab-Pro** (research, backtests, journal) | `StratLab-Pro` | `http://localhost:3000` | `https://lab.example.com` | Yes |
| **Literouter inference** | `Literouter` | `http://127.0.0.1:18440` | internal network only | **Never** |
| **Literouter admin** | `Literouter` | `http://127.0.0.1:18430` | LAN/VPN only, **never proxied** | Admin only |

- Apps live on **separate hosts (subdomains) or ports**, never under path prefixes. No app needs a base-path rewrite.
- **Terminal and StratLab-Pro must remain fully usable when accessed directly** (without the Shell), including Terminal's Electron desktop build.
- **OmniRoute is retired.** Literouter is the only AI gateway. No app may call an LLM provider directly.
- **Live trading is out of scope for this phase.** See §8.

### 1.1 Environment variables (names are part of the contract)

| Variable | Set in | Meaning |
| :--- | :--- | :--- |
| `ECOSYSTEM_SSO` | terminal, StratLab-Pro | `off` (default) \| `optional` \| `required` — see §2 |
| `ECOSYSTEM_SHELL_URL` | terminal, StratLab-Pro | Public Shell URL, e.g. `http://localhost:8088`. Unset = no Shell integration |
| `ECOSYSTEM_JWT_PUBLIC_KEY` | terminal, StratLab-Pro | Ed25519 public key (SPKI PEM, `\n` escaped allowed) |
| `ECOSYSTEM_JWT_PUBLIC_KEY_NEXT` | terminal, StratLab-Pro | Optional second key for rotation |
| `ECOSYSTEM_JWT_PRIVATE_KEY` | Shell only | Ed25519 private key (PKCS8 PEM). Never leaves the Shell |
| `ECOSYSTEM_OWNER_SUB` | all except Literouter | Stable subject of the owner account. Default `owner` |
| `TERMINAL_PUBLIC_URL` / `STRATLAB_PUBLIC_URL` | Shell, terminal, StratLab-Pro | Browser-facing URLs used for deep links and redirects |
| `TERMINAL_BASE_URL` + `TERMINAL_SERVICE_TOKEN` | StratLab-Pro | Server-to-server access to Terminal |
| `TERMINAL_API_TOKEN` + `TERMINAL_SERVICE_SCOPES` | terminal | Accepted service token + its scopes (comma list) |
| `STRATLAB_BASE_URL` + `STRATLAB_SERVICE_KEY` | terminal | Server-to-server access to StratLab-Pro |
| `STRATLAB_SERVICE_KEY` + `STRATLAB_SERVICE_SCOPES` | StratLab-Pro | Accepted service key + its scopes (comma list) |
| `LITEROUTE_BASE_URL` + `LITEROUTE_API_KEY` | terminal | Literouter inference access (existing names) |
| `LITEROUTE_BASE_URL` + `LITEROUTE_SERVICE_KEY` | StratLab-Pro | Literouter inference access (existing names) |

---

## 2. Identity & single sign-on (`eco_session`)

**Goal:** one login across the ecosystem, while Terminal and StratLab-Pro keep their own local login for direct access.

### 2.1 Token
- The **Shell** is the only issuer. It sets cookie **`eco_session`** containing a compact JWS (JWT):
  - Header: `{"alg":"EdDSA","typ":"JWT","kid":"<key id>"}` (Ed25519).
  - Claims:

| Claim | Type | Rule |
| :--- | :--- | :--- |
| `iss` | string | Must equal `ecosystem-shell` |
| `aud` | string[] | Must contain the verifying app id: `terminal` or `stratlab` |
| `sub` | string | Stable user id, regex `^[a-zA-Z0-9._@-]{1,128}$`. The owner is `ECOSYSTEM_OWNER_SUB` (default `owner`) |
| `name` | string | Display name, ≤ 80 chars |
| `roles` | string[] | Subset of `owner`, `viewer` |
| `sid` | string | Shell session id (for logout/revocation logging) |
| `iat`, `exp` | int (epoch s) | Reject if `exp <= now - 60` (60 s skew). Max lifetime 30 days |

- Cookie attributes: `HttpOnly; Path=/; SameSite=Lax; Secure` (omit `Secure` only on `http://localhost`). In production set `Domain=` to the shared parent domain (e.g. `.example.com`). On localhost omit `Domain` (cookies are shared across ports on the same host).

### 2.2 Verification (Terminal & StratLab-Pro)
- Verify with Node's built-in `crypto.verify(null, data, publicKey, signature)` — **no new dependency required**. Accept `ECOSYSTEM_JWT_PUBLIC_KEY` or `ECOSYSTEM_JWT_PUBLIC_KEY_NEXT`.
- Reject when: `alg` ≠ `EdDSA`, bad signature, wrong `iss`, app id not in `aud`, expired, `sub` fails regex.
- **Modes** (`ECOSYSTEM_SSO`):
  - `off` — ignore `eco_session` entirely (today's behaviour).
  - `optional` — a valid `eco_session` signs the user in; otherwise the app's **own local login** is used.
  - `required` — no valid `eco_session` → redirect to `{ECOSYSTEM_SHELL_URL}/auth/login?returnTo=<url-encoded current URL>`. Local login stays available at the app's existing login route as a break-glass fallback.
- `returnTo` handling everywhere: absolute URL whose origin is exactly one of `ECOSYSTEM_SHELL_URL`, `TERMINAL_PUBLIC_URL`, `STRATLAB_PUBLIC_URL`; otherwise ignore it.
- **Logout:** if the current session came from `eco_session`, the app's logout button navigates to `{ECOSYSTEM_SHELL_URL}/auth/logout?returnTo=<url>`. Local sessions log out locally.
- **Mutating requests** authenticated by `eco_session` still require the app's existing CSRF protection.

### 2.3 Subject mapping (who is "the user" in each app)
- **Terminal** (single operator): both its local login and `eco_session` map to subject `ECOSYSTEM_OWNER_SUB`. This value is used for `X-App-User-Id`, workspace sync, alerts and fills. Never use a per-session hash as a user id.
- **StratLab-Pro** (multi-user): add column `users.external_subject` (unique, nullable). `eco_session.sub` maps to the user with that `external_subject`. The bootstrap admin gets `external_subject = ECOSYSTEM_OWNER_SUB`. Unknown subjects with role `owner`/`viewer` are auto-provisioned as non-admin users.

### 2.4 Shared test vectors (TEST ONLY — never use in any deployment)
```text
ECOSYSTEM_JWT_PUBLIC_KEY (test):
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAeRm4I60kQEodPckYnYyuYEvXFcsdf5yJKgXZoCPuR+Q=
-----END PUBLIC KEY-----

ECOSYSTEM_JWT_PRIVATE_KEY (test, Shell tests only):
-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIBdtT+EITJxGS55G32wMxxEn4UMmb4nV1xgmyfuzsoCH
-----END PRIVATE KEY-----
```
Claims used: `iss=ecosystem-shell, aud=[terminal,stratlab], sub=owner, name=Owner, roles=[owner], sid=test-session-1, iat=1765000000`.

| Vector | Expected | Token |
| :--- | :--- | :--- |
| `VALID` (exp 2100-01-01) | accept, `sub=owner` | `eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImVjby10ZXN0LTEifQ.eyJpc3MiOiJlY29zeXN0ZW0tc2hlbGwiLCJhdWQiOlsidGVybWluYWwiLCJzdHJhdGxhYiJdLCJzdWIiOiJvd25lciIsIm5hbWUiOiJPd25lciIsInJvbGVzIjpbIm93bmVyIl0sInNpZCI6InRlc3Qtc2Vzc2lvbi0xIiwiaWF0IjoxNzY1MDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.8da-mniwLNELlU3hNU6llkvxn0k8s6i8Fi50ggkOPNy6A36BJUzvVpZuW6CzHcUNQlexZiJXKvWi6wjtMCMFAQ` |
| `EXPIRED` | reject (expired) | `eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImVjby10ZXN0LTEifQ.eyJpc3MiOiJlY29zeXN0ZW0tc2hlbGwiLCJhdWQiOlsidGVybWluYWwiLCJzdHJhdGxhYiJdLCJzdWIiOiJvd25lciIsIm5hbWUiOiJPd25lciIsInJvbGVzIjpbIm93bmVyIl0sInNpZCI6InRlc3Qtc2Vzc2lvbi0xIiwiaWF0IjoxNzY1MDAwMDAwLCJleHAiOjE3NjUwMDM2MDB9.L90TrpVVYTdmsfy15oKdPtXPXkVqtr7e7mTWQdMQcMlaaIe_etbDMw1TNF624bbb-UMuo9RtKWYWNyVDqNv6DA` |
| `WRONGAUD` (aud=[other]) | reject (audience) | `eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImVjby10ZXN0LTEifQ.eyJpc3MiOiJlY29zeXN0ZW0tc2hlbGwiLCJhdWQiOlsib3RoZXIiXSwic3ViIjoib3duZXIiLCJuYW1lIjoiT3duZXIiLCJyb2xlcyI6WyJvd25lciJdLCJzaWQiOiJ0ZXN0LXNlc3Npb24tMSIsImlhdCI6MTc2NTAwMDAwMCwiZXhwIjo0MTAyNDQ0ODAwfQ.dTcd839T1ip1J3rHxbyck45hkAaEO-Z7d0guz6Jka5IDnMDpKJlpYgAD_djTUnup525RAhvQa5ZeV8k42pwHDA` |
| `VALID` with last signature char changed | reject (signature) | — |

The Shell's tests must prove that signing the `VALID` claims with the test private key produces a token that verifies with the test public key.

---

## 3. Service-to-service calls

| Caller → Callee | Auth header | Callee accepts (env) | Caller holds (env) | Scopes required |
| :--- | :--- | :--- | :--- | :--- |
| Terminal → Literouter | `Authorization: Bearer <key>` | Literouter virtual key (`lgw_…`) | `LITEROUTE_API_KEY` | alias allowlist: `terminal-*` |
| StratLab-Pro → Literouter | `Authorization: Bearer <key>` | Literouter virtual key (`lgw_…`) | `LITEROUTE_SERVICE_KEY` | alias allowlist: `research-assistant`, `strategy-drafter`, `fast-research` |
| StratLab-Pro → Terminal | `Authorization: Bearer <token>` | `TERMINAL_API_TOKEN` + `TERMINAL_SERVICE_SCOPES` | `TERMINAL_SERVICE_TOKEN` | `bars.export`, `smart-money.snapshot.read` |
| Terminal → StratLab-Pro | `Authorization: Bearer <key>` | `STRATLAB_SERVICE_KEY` + `STRATLAB_SERVICE_SCOPES` | `STRATLAB_SERVICE_KEY` | `journal.fills.write`, `signals.overlay.read` |

**Required on every service call:**
- `X-Request-Id: <uuid v4>` — reuse the inbound request's id if it is a valid UUID, otherwise generate one. Log it on both sides.
- `X-App-User-Id: <sub>` — the subject from §2.3. Callees trust this header **only** when the bearer credential is valid; otherwise it is ignored.
- Retired headers (must no longer be sent): `X-User-Subject`, `X-App-Id`, `X-Terminal-User`, `X-Terminal-Client`.
- Compare secrets with a timing-safe comparison. Service credentials never reach a browser.
- Timeouts: connect ≤ 5 s, total ≤ 30 s (AI streaming: idle ≤ 60 s, total ≤ 300 s).

---

## 4. Error envelope (all JSON APIs in this file)

```json
{ "error": { "code": "snake_case_code", "message": "Human readable", "request_id": "uuid" } }
```
Literouter additionally includes `"type"` (OpenAI-compatible). Common codes: `unauthorized` (401), `forbidden_scope` (403), `not_found` (404), `validation_failed` (422), `range_too_large` (413), `rate_limited` (429, with `Retry-After`), `upstream_unavailable` (503), `live_not_enabled` (422).

---

## 5. Literouter AI contract (v1.1)

- Endpoints on the inference port: `GET /health/live`, `GET /health/ready`, `GET /v1/models`, `POST /v1/chat/completions` (OpenAI-compatible, SSE when `stream: true`), `POST /v1/messages`.
- **Aliases** (all `privacyClass: private-no-cache`, `strictTargets: true`, all support `streaming`, `tools`, `structured_output`):

| Alias | Consumer | Max context | Max output | Use |
| :--- | :--- | ---: | ---: | :--- |
| `terminal-assistant` | Terminal | 128,000 | 4,096 | Default chart copilot |
| `terminal-fast` | Terminal | 64,000 | 2,048 | Quick answers |
| `terminal-deep` | Terminal | 200,000 | 8,192 | Long analysis |
| `research-assistant` | StratLab-Pro | 200,000 | 8,192 | Default research assistant |
| `strategy-drafter` | StratLab-Pro | 128,000 | 4,096 | Strategy YAML drafting (strict JSON schema) |
| `fast-research` | StratLab-Pro | 64,000 | 2,048 | Quick answers |

- Upstream model ids are **Literouter configuration, not contract**. Callers only use aliases.
- **Caller fallback rule:** on `403 alias_not_allowed` for `terminal-fast`/`terminal-deep`, retry once with `terminal-assistant`; for `strategy-drafter`/`fast-research`, retry once with `research-assistant`. Log a warning once per process. (This is the only allowed client retry; never retry on any other error.)
- **Error codes** (`error.code` is always present):

| HTTP | `error.code` |
| :--- | :--- |
| 400 | `forbidden_upstream_override`, `output_limit_exceeded`, `unsupported_capability`, `unsupported_content` |
| 401 | `invalid_api_key`, `key_revoked`, `key_expired` |
| 402 | `budget_exceeded` |
| 403 | `alias_not_allowed` |
| 413 | `payload_too_large`, `context_length_exceeded` |
| 429 | `rate_limit_error` (+ `Retry-After`) |
| 502 | `upstream_stream_error` (mid-stream failure; delivered as SSE `event: error`) |
| 503 | `upstream_exhausted` |
| 504 | `upstream_timeout` |

---

## 6. Domain schemas (v1)

All timestamps are RFC 3339 UTC strings ending in `Z`. Unknown fields must be ignored by consumers.

### 6.1 `CanonicalInstrument`
`instrumentId` format `<class>:<venue>:<id>`, regex `^[a-z][a-z0-9_-]{0,15}:[a-z0-9._-]{1,32}:[A-Za-z0-9._:/^-]{1,64}$`. Examples: `equity:xnas:AAPL`, `spot:binance:BTCUSDT`, `perpetual:hyperliquid:ETH`, `forex:oanda:EUR_USD`. `assetClass` ∈ `equity, etf, spot, perpetual, future, forex, index, option, token`.

### 6.2 `CanonicalBar`
| Field | Type / rule |
| :--- | :--- |
| `schemaVersion` | `1` |
| `instrumentId` | §6.1 |
| `interval` | one of `1m, 5m, 15m, 1h, 4h, 1d, 1w` |
| `openTime`, `closeTime` | RFC 3339 UTC, `closeTime >= openTime` |
| `timeMeaning` | `bar-open` |
| `calendar` | e.g. `XNYS`, `24x7` |
| `exchangeTimezone` | IANA, e.g. `America/New_York`, `UTC` |
| `sessionScope` | `rth` \| `extended` \| `24x7` |
| `adjustments` | `none` \| `split` \| `split+dividend` |
| `status` | `final` \| `partial` |
| `provider` | e.g. `yahoo`, `moomoo`, `binance`, `alpaca` |
| `retrievedAt` | RFC 3339 UTC |
| `open, high, low, close` | finite numbers, `high >= max(open, close, low)`, `low <= min(open, close)` |
| `volume` | finite, `>= 0` |

**4h aggregation rule:** `24x7` instruments use UTC buckets starting 00:00, 04:00, 08:00, 12:00, 16:00, 20:00. US equities (`XNYS`, `rth`) use two session buckets per day: 09:30–13:30 and 13:30–16:00 America/New_York (DST-aware).

### 6.3 `CanonicalSignal`
`schemaVersion` (1), `sourceEventId` (≤128), `instrumentId`, `observedAt`, `availableAt` (consumers must never show a signal before `availableAt`), `eventTime?`, `algorithmVersion` (≤64), `rawSourceRef` (≤256), `revision` (int ≥1), `confidence: { score: 0..1, semantics: calibrated_probability | heuristic_score | inferred_positioning }`, `direction?` (`long|short|neutral`), `label?` (≤80), `color?` (`#rgb`–`#rrggbbaa`), `shape?` (`arrowUp|arrowDown|circle|square`), `position?` (`aboveBar|belowBar|inBar`), `strategyId?`, `backtestId?`, `datasetId?` (each ≤64).

### 6.4 `ClosedTradeFill` (new)
| Field | Type / rule |
| :--- | :--- |
| `schemaVersion` | `1` |
| `fillId` | UUID v4, globally unique, **idempotency key** |
| `orderId` | string ≤64 |
| `ownerSub` | §2.1 `sub` regex; must equal the request's `X-App-User-Id` |
| `instrumentId` | §6.1 |
| `side` | `long` \| `short` |
| `qty` | number > 0 |
| `entryPrice`, `exitPrice` | number > 0 |
| `entryTime`, `exitTime` | RFC 3339 UTC, `exitTime >= entryTime` |
| `fees` | number ≥ 0, in `currency` |
| `currency` | ISO code or asset, e.g. `USD`, `USDT` |
| `slippageBps` | number (signed; positive = worse than reference) |
| `source` | `paper` \| `live` — **only `paper` is accepted in this phase** |
| `venue` | e.g. `paper`, later broker id |
| `strategyId?` | string ≤64 (StratLab strategy id if the trade followed a StratLab signal) |
| `signalSourceEventId?` | `CanonicalSignal.sourceEventId` that triggered the trade |
| `notes?` | string ≤500 |

---

## 7. Endpoints

### E1 — `GET {TERMINAL}/api/export/bars` (provider: Terminal, consumer: StratLab-Pro)
- Flag: Terminal `ECO_EXPORT_BARS=1`. Auth: §3 scope `bars.export`.
- Query: `instrumentId` (required), `interval` (required, §6.2), `from`, `to` (RFC 3339, required), `adjustments` (default `split`), `includePartial` (default `false`).
- Limit: max **50,000** bars per response → otherwise `413 range_too_large` (consumer splits the range).
- `200` body:
```json
{ "schemaVersion": 1, "instrumentId": "equity:xnas:AAPL", "interval": "1d", "adjustments": "split",
  "from": "2026-12-10T00:00:00Z", "to": "2026-12-12T00:00:00Z", "provenanceClass": "REAL",
  "provider": "yahoo", "generatedAt": "2026-12-12T01:00:05Z",
  "contentDigest": "sha256:<hex>", "bars": [ /* CanonicalBar[] ascending by openTime */ ] }
```
- **`contentDigest`** = `sha256:` + hex SHA-256 of the UTF-8 **canonical JSON** of the `bars` array: object keys sorted lexicographically at every level, no whitespace, numbers and strings serialised as JavaScript `JSON.stringify` does. Consumer recomputes and rejects mismatches. Test vector: the two bars in §10 `bars-export.json` must produce `sha256:b0675fd1f80b31fcb9af769c007d80d0ffca331bca5a1c476c61a3b3210c2245`.
- `provenanceClass` is always `REAL` (synthetic data is never exported).

### E2 — `GET {TERMINAL}/api/modules/smart-money/snapshots` (provider: Terminal, consumer: StratLab-Pro)
- Auth: scope `smart-money.snapshot.read`. **Keep the existing v1 snapshot format that both repos already implement and test** (Terminal `modules/smart-money` export ↔ StratLab `smartMoneySnapshotService` importer). Do not change it in this phase. StratLab enforces `available_at <= decisionTime`.

### E3 — `GET {STRATLAB}/api/signals/overlay` (provider: StratLab-Pro, consumer: Terminal backend)
- Flag: StratLab `ECO_SIGNALS_OVERLAY=1`. Auth: scope `signals.overlay.read`. Results are filtered to strategies owned by `X-App-User-Id`.
- Query: `instrumentId` (required), `from`, `to` (required), `strategyId?`, `backtestId?`.
- `200`: `{ "schemaVersion": 1, "signals": CanonicalSignal[] }`, max 5,000 signals, ascending by `availableAt`.
- Terminal's browser never calls StratLab directly; Terminal proxies through its own backend.

### E4 — `POST {STRATLAB}/api/journal/fills` (provider: StratLab-Pro, consumer: Terminal backend)
- Flag: StratLab `ECO_FILLS_INGEST=1`; Terminal `ECO_FILLS_PUSH=1`. Auth: scope `journal.fills.write`.
- Body: `{ "schemaVersion": 1, "fills": ClosedTradeFill[] }` (1–500 items).
- `200`: `{ "accepted": 3, "duplicates": 1, "rejected": [ { "fillId": "…", "code": "live_not_enabled", "message": "…" } ] }`.
- Idempotent on `fillId` (a repeated `fillId` counts as `duplicate`, never double-inserts).
- Consumer uses a durable **outbox**: retry on network error, `429`, `5xx` with exponential backoff (1 s → 5 min, max 24 h); never retry other `4xx`; record per-fill rejections.

### E5 — `GET {APP}/api/eco/summary` (providers: Terminal, StratLab-Pro; consumer: Shell browser)
- Flag: `ECO_SUMMARY=1` in each app. Auth: `eco_session` cookie only. CORS: allow exactly `ECOSYSTEM_SHELL_URL` with `Access-Control-Allow-Credentials: true`; `GET` only.
- Terminal `200`:
```json
{ "service": "terminal", "generatedAt": "…", "watchlist": [ { "instrumentId": "…", "displaySymbol": "AAPL", "last": 254.35, "changePct": 0.57 } ],
  "activeAlerts": 4, "triggeredAlerts24h": 1, "openPaperPositions": 2, "paperDayPnl": 132.5, "paperCurrency": "USD" }
```
  (`watchlist` ≤ 10 items.)
- StratLab-Pro `200`:
```json
{ "service": "stratlab", "generatedAt": "…", "recentBacktests": [ { "id": "42", "strategyName": "…", "cagrPct": 18.2, "maxDrawdownPct": -9.1, "finishedAt": "…" } ],
  "runningJobs": 1, "fillsLast7d": 12, "driftWarnings": 0 }
```
  (`recentBacktests` ≤ 5 items.)

### E6 — Deep links (browser navigation)
- Terminal: `{TERMINAL_PUBLIC_URL}/workspace?instrumentId=&tf=&t=&strategyId=&backtestId=`
- StratLab-Pro: `{STRATLAB_PUBLIC_URL}/research/<page>?strategyId=&backtestId=&symbol=&snapshotId=` where `<page>` ∈ `datasets, strategies, backtests, optimization, validation, portfolio, risk, blotter, smart-money, journal, ai, settings`.
- Unknown parameters are ignored; invalid values fall back to defaults; no parameter is ever rendered as HTML.

### E7 — Health
- Terminal & StratLab-Pro `GET /api/health` → includes `{ "service": "terminal"|"stratlab", "version": "…", "contractVersion": "1.0.0" }` (no auth, no secrets).
- Shell `GET /healthz` → `{ "service": "shell", "contractVersion": "1.0.0" }`.

---

## 7A. Shared UI pieces

### App switcher web component
- Served by the Shell at `{ECOSYSTEM_SHELL_URL}/eco/app-switcher.js` (ES module, no dependencies, < 15 KB).
- Usage in Terminal and StratLab-Pro, **only when `ECOSYSTEM_SHELL_URL` is set**:
```html
<script type="module" src="{ECOSYSTEM_SHELL_URL}/eco/app-switcher.js"></script>
<eco-app-switcher current="terminal"></eco-app-switcher>
```
- Renders a 44×44 px button (grid icon) that opens a menu: Home (Shell), Terminal, StratLab-Pro, signed-in name, Log out. Each app places it in its own header (desktop) and mobile header — **no extra bar is added**, so existing bottom navigation stays untouched.
- If the script fails to load, the app shows nothing (or a plain "Apps" link to the Shell). CSP: add the Shell origin to `script-src` and `connect-src`.
- The component reads the signed-in name from `GET {SHELL}/auth/me` (cookie, CORS with credentials) → `{ "sub": "owner", "name": "Owner", "roles": ["owner"] }` or `401`.

### Design tokens (all four UIs should use these values)
| Token | Value |
| :--- | :--- |
| `--eco-bg` / `--eco-surface` / `--eco-border` | `#0b0e14` / `#131722` / `#2a2e39` |
| `--eco-text` / `--eco-muted` | `#d1d4dc` / `#787b86` |
| `--eco-accent` | `#2962ff` |
| `--eco-up` / `--eco-down` | `#26a69a` / `#ef5350` |
| `--eco-radius` | `8px` |
| `--eco-font` | `Inter, system-ui, sans-serif` (self-hosted) · numbers `font-variant-numeric: tabular-nums` |
| Breakpoints | `640px` phone · `768px` tablet · `1024px` small desktop · `1280px` desktop |
| Touch target | ≥ 44×44 px on `pointer: coarse` |
| Mobile bottom nav height | 56 px + `env(safe-area-inset-bottom)` |

---

## 8. Live trading — reserved, not enabled

- This phase is **paper only**. `ClosedTradeFill.source = "live"` is rejected by StratLab with `422 live_not_enabled`.
- Terminal builds its order system behind a `BrokerAdapter` interface with **only** a `PaperBrokerAdapter`. No real broker code, credentials or endpoints are added. StratLab-Pro keeps reporting `liveTrading.supported: false`.
- Prerequisites recorded for a future phase (do not build now): per-order confirmation, kill switch, broker reconciliation, immutable order audit log, 2FA for enabling live mode, and a separate approval of this contract (v2).

## 9. Versioning
- Additive optional fields → minor bump (1.1.0). Anything else → major bump. All four copies must carry the same version.

## 10. Fixtures (copy into `test/fixtures/ecosystem/`)

`bars-export.json`
```json
{"schemaVersion":1,"instrumentId":"equity:xnas:AAPL","interval":"1d","adjustments":"split","from":"2026-12-10T00:00:00Z","to":"2026-12-12T00:00:00Z","provenanceClass":"REAL","provider":"yahoo","generatedAt":"2026-12-12T01:00:05Z","contentDigest":"sha256:b0675fd1f80b31fcb9af769c007d80d0ffca331bca5a1c476c61a3b3210c2245","bars":[{"schemaVersion":1,"instrumentId":"equity:xnas:AAPL","interval":"1d","openTime":"2026-12-10T14:30:00Z","closeTime":"2026-12-10T21:00:00Z","timeMeaning":"bar-open","calendar":"XNYS","exchangeTimezone":"America/New_York","sessionScope":"rth","adjustments":"split","status":"final","provider":"yahoo","retrievedAt":"2026-12-12T01:00:00Z","open":250.1,"high":253.4,"low":249.8,"close":252.9,"volume":41234567},{"schemaVersion":1,"instrumentId":"equity:xnas:AAPL","interval":"1d","openTime":"2026-12-11T14:30:00Z","closeTime":"2026-12-11T21:00:00Z","timeMeaning":"bar-open","calendar":"XNYS","exchangeTimezone":"America/New_York","sessionScope":"rth","adjustments":"split","status":"final","provider":"yahoo","retrievedAt":"2026-12-12T01:00:00Z","open":252.9,"high":255,"low":251.2,"close":254.35,"volume":38900111}]}
```

`signals-overlay.json`
```json
{"schemaVersion":1,"signals":[{"schemaVersion":1,"sourceEventId":"bt-42-entry-1","instrumentId":"equity:xnas:AAPL","observedAt":"2026-12-11T21:00:00Z","availableAt":"2026-12-11T21:00:00Z","algorithmVersion":"stratlab-engine-1","rawSourceRef":"backtest:42","revision":1,"confidence":{"score":0.62,"semantics":"heuristic_score"},"direction":"long","label":"Entry","color":"#26a69a","shape":"arrowUp","position":"belowBar","strategyId":"7","backtestId":"42"}]}
```

`fills-request.json`
```json
{"schemaVersion":1,"fills":[{"schemaVersion":1,"fillId":"3f1c2b9e-7a44-4d1e-9a0c-2f6b8e1d5a10","orderId":"ord-1001","ownerSub":"owner","instrumentId":"equity:xnas:AAPL","side":"long","qty":10,"entryPrice":252.9,"exitPrice":254.35,"entryTime":"2026-12-11T14:31:00Z","exitTime":"2026-12-11T20:55:00Z","fees":1.0,"currency":"USD","slippageBps":2.5,"source":"paper","venue":"paper","strategyId":"7","signalSourceEventId":"bt-42-entry-1"}]}
```

`fills-response.json`
```json
{"accepted":1,"duplicates":0,"rejected":[]}
```

`error-example.json`
```json
{"error":{"code":"forbidden_scope","message":"Missing required scope journal.fills.write","request_id":"0b6f8a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"}}
```