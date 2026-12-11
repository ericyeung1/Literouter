# Literoute: architecture review and migration plan (standalone)

## Platform context (this file is self-contained)

You can see only ONE repository. Two sibling projects exist that you cannot read: the other two of Terminal (live charting/replay/screening workspace), StratLab Pro (research/backtesting platform) and Literoute (AI gateway). Do not guess their code. Where this plan needs them, build against the CONTRACTS below, use fakes/stubs in tests, and list unmet dependencies in your report.

Target responsibilities (PROPOSED):
- Terminal: charts, replay, live screening, live Smart Money views/collectors/alerts.
- StratLab Pro: strategies, immutable research datasets, backtests, optimization, validation, risk, journal, historical Smart Money research on frozen snapshots.
- Literoute: AI transport only (provider keys, model aliases, routing, quotas, streaming, usage). Both apps call it from their BACKENDS.

Evidence labels: DOCUMENTED = stated in earlier reviews dated 2026-12-10/11, not re-verified; PROPOSED = target design; VERIFY = inspect code/run tests first. Direct repository access was unavailable when this was written, so nothing here is a verified code audit.

## Work order inside this repo and blockers

Give the AI ONE step at a time, in this order. Each step ends with a written report (SHA, files changed, tests run, open items).
1. L00 identify and assess -> report only. Blocker: none. If repo identity or runtime is unclear, STOP and ask the owner.
2. L01 deployment and admin separation. Blocker: L00.
3. L02 scoped app keys, policy, attribution. Blocker: L01.
4. L03 aliases, streaming, client contract. Blocker: L02. Publishing this contract and a staging endpoint unblocks Terminal T03 and StratLab S04.
5. L04 observability, privacy, budgets.
6. L05 consumer rollout and cleanup. Blocker: both apps' adapters exist; do last.


---

# Literoute AI gateway migration plan

Date: 2026-12-11
Status: DESIGN PROPOSAL; repository identity and implementation UNVERIFIED.
Shared contracts are included below.

## 1. Important evidence limitation

No Literoute source/configuration was available in this review. Do not assume it is LiteLLM, a similarly named public service, or a particular language/framework. First establish exact repo, SHA, license, runtime, existing API, deployment and ownership. This is a hard prerequisite for production changes.

If the repo is a LiteLLM distribution/fork, prefer configuring supported native gateway features over building a duplicate TypeScript gateway. If it is custom, assess it against the acceptance matrix below. Do not rewrite functioning infrastructure purely to match the apps' language.

Reference: official LiteLLM virtual-key documentation describes model restrictions, usage tracking, master/admin key separation, and PostgreSQL requirements for that documented key-management setup:
https://docs.litellm.ai/docs/proxy/virtual_keys
These features must be verified against the installed version, license and deployment. This document does not promise that every desired control is free or supported natively.

## 2. Target responsibilities and exclusions

Own:
- Authenticated AI API for Terminal and StratLab backends.
- Provider credentials, approved model aliases, capability routing and bounded fallback/retry.
- Streaming transport, cancellation propagation, timeouts and concurrency control.
- Per-app and, when supported securely, per-user quotas, usage, budget enforcement and diagnostic metadata.
- Separate administration of keys, providers, routing policy and health/readiness.

Do not own:
- Trading strategies, chart state, wallet ingestion, backtest jobs or market data.
- Domain system prompts, strategy YAML interpretation, resource-level trading-app authorization or execution of app tools.
- A replacement identity provider for both applications without a separately designed reason.
- Arbitrary URL proxying, open provider selection, broad unauthenticated public access or shared browser-visible keys.

## 3. Proposed north-south contract

Initial supported subset:
- POST /v1/chat/completions: text chat, optional streaming; tool and structured-output capabilities only after tests.
- GET /v1/models: authenticated list of permitted aliases/capabilities, or backend-managed static alias configuration if list filtering is unsupported.
- /health/live and /health/ready: illustrative paths; use actual runtime equivalents. Minimal public health, protected diagnostics.
- Admin endpoints isolated on private network/interface or strong admin authentication; never exposed through app inference proxy.

App backend request example (alias is proposed):
```json
{
  "model": "research-assistant",
  "messages": [{"role": "user", "content": "Explain this authorized run summary"}],
  "stream": true,
  "max_tokens": 1200
}
```

Pin supported request fields per installed provider/runtime. Some providers use different output-limit fields; gateway adapter must normalize or reject explicitly. Do not silently drop unsupported tool/schema constraints. Multimodal inputs, embeddings, batch APIs and arbitrary plugins are out of initial scope unless inventory proves a consumer needs them.

Errors should map to stable categories and appropriate HTTP semantics: invalid request (400), invalid key (401), forbidden alias/action (403), exhausted quota (429), upstream failure/unavailable (502/503), timeout (504). Include safe message and request ID, not raw credentials or provider exception dumps. Preserve Retry-After when meaningful.

## 4. PR sequence

### L00 — Identify and assess current gateway

Read full configuration, provider adapters, auth, routing, retries, stream forwarding, admin endpoints, persistence, Docker/ingress files, dependency versions, tests, log sinks and secret-loading code. Record exact package/image digests and license.

Create support matrix with columns: required capability, native support, installed-version evidence, configuration, missing code, test, license restriction. Cover chat, SSE, cancel, model alias filtering, app keys, user attribution, quotas, spend, readiness, tools and structured output.

Inventory current consumers and secret locations without printing secret values. Determine whether existing conversations/configuration/key DB need migration. If repo identity remains unclear, stop: do not replace it with an unrelated project from search results.

Exit: reproducible staging startup and actual API/auth discovery with source-level evidence.

### L01 — Deployment and admin separation

- Pin runtime/image and dependencies; prefer supported upstream release over a deep fork if feasible. Review migration notes for any upgrade.
- Deploy inference on private app network; public TLS ingress only if needed. Restrict admin surface separately. Expose no database port publicly.
- Use secrets manager/container secret injection or protected environment configuration, restrictive mounts and unprivileged runtime where supported. No provider keys in committed config or image layers.
- Validate upstream destinations from trusted config. Requests cannot supply arbitrary base_url/provider credentials or steer gateway into internal metadata/private services.
- Set trusted proxies explicitly, request/header/body limits, connect/idle/total timeouts and graceful shutdown/drain. Restrict app-to-provider egress; apps should only reach gateway for inference after cutover.
- Back up state (keys/config/usage if stored), test restore and document schema upgrade compatibility.

Readiness checks correct configuration and necessary dependencies; provider health surfaced separately. A failure at one upstream should not create endless orchestrator restart loops or expensive health completions.

Tests: network access matrix, no browser access with service key, admin route denial from app identity, secret redaction, invalid upstream configuration and restart/restore.

### L02 — Scoped app identities, policy and attribution

- Separate non-admin service keys for Terminal and StratLab; separate staging/production and optionally app instances. Never use gateway master key for inference clients.
- Allow only approved aliases/routes, output sizes and concurrency; key rotation with overlap and revocation tests.
- Per-user identity is asserted by an authenticated app backend after validating its user session. Discard client-supplied identity headers and remap them. Define whether app identity can act for multiple users and how this is audited.
- Gateway quotas protect infrastructure; each app still authorizes resource access and tool actions. No gateway key grants access to strategies or wallet lists.
- Define numeric quotas/budgets from measured use and provider pricing; do not invent fixed limits in migration code. Document atomic or conservative enforcement under concurrency and restart.
- For a small local setup without native virtual keys, use a minimal authenticated ingress with separate app credentials as an interim option; do not claim this provides persistent per-user budgets unless actually implemented and tested.
- If installed LiteLLM key management needs PostgreSQL, provision it and test migrations/backup or explicitly select a simpler supported profile. Do not assume SQLite is a drop-in replacement.

Tests: key A cannot access app B policy/admin operations; revoked/expired key denied; allowed model filtering; forged user metadata denied/replaced; concurrent quota race; durable counters after restart as required.

### L03 — Model policy, reliable streaming and client package

- Define stable proposed aliases terminal-assistant and research-assistant (names may change after inventory). Alias policy includes provider/model version, tool/schema capabilities, maximum context/output, privacy constraints, and fallback set.
- Do not route solely by lowest price. Research output requiring schemas/tools must not fallback to a model lacking them. If research requires fixed model behavior, allow a pinned alias/version.
- Centralize bounded retry and circuit breaking in gateway. Retry only classified transient failures within one total deadline, honoring provider restrictions and backoff/jitter. Do not retry validation/auth errors.
- Once response content has been delivered downstream, do not transparently restart/fallback as a new answer. Signal stream failure and let the user intentionally retry.
- Preserve streaming frame boundaries semantically, tool-call IDs/argument deltas, finish reason, usage when supported and UTF-8 across chunks. Backpressure and bounded buffering are required.
- Propagate disconnect/abort to provider where supported; record possible residual provider billing when cancellation cannot be guaranteed.
- Supply small versioned backend client package or OpenAPI/client adapter with explicit capabilities. Share transport/schema code, not trading prompts or application stores. Avoid bringing a large provider SDK into both apps when ordinary HTTP suffices.

Tests: non-stream/stream parity, slow reader, early disconnect, malformed/truncated upstream event, multi-byte chunks, tool-argument chunks, unsupported structured output, provider 429/5xx, deadline, partial-output failure, no double billing from client+gateway retry storm.

Exit: Terminal T03 and StratLab S04 consumer suites pass against this staging deployment with fake-provider tests plus explicitly authorized low-cost live smoke tests. Do not call paid models unnecessarily in CI.

### L04 — Observability, privacy and budgets

- Correlate app request ID with gateway/upstream request ID. Log app identity, authorized user pseudonym if required, alias, selected provider/model, status, latency, time-to-first-token, cancellation and token counts.
- Track estimated cost with pricing version; distinguish estimated/missing usage from provider-confirmed billing. Free-tier calls still have rate/concurrency limits.
- Default no raw prompt/completion logging. Explicit opt-in retention, access, redaction and deletion policy for debugging. App retains conversation history under its own policy; avoid three copies of the same chat by default.
- Shared semantic/prompt caching disabled initially for private trading context. If enabled later, isolate by tenant/user/privacy class and include prompt/model/version parameters; verify no cross-user leakage.
- Alerts: sustained error/timeout rate, budget near limit, quota failures, upstream degradation, abnormal model usage, key misuse and log/storage failure.
- Administrative audits capture config/key changes without secret values. Rotate keys without exposing historical key material in generated docs.

Tests: secret canaries absent from logs/traces/error payloads; usage/cost attribution matches known fake-provider requests; quota enforcement under concurrency; retention deletion and backup-access policy verified.

### L05 — Controlled consumer rollout and cleanup

1. Deploy staging gateway with app-scoped keys and alias policy.
2. Run contract suites; compare request/response behavior with fixed fixtures. Do not shadow-send live private chat to a second provider by default: that doubles disclosure and potentially cost.
3. Enable Terminal gateway adapter for an explicit local/staging cohort; verify streaming, cancellation and chart-context privacy.
4. Enable StratLab adapter; verify draft schema and no automatic execution.
5. Roll out incrementally with predefined error/latency/usage thresholds measured against baseline. Agree thresholds before release, not after an incident.
6. Confirm app provider egress has stopped; remove browser key UI and redundant provider secrets after approved rollback window.
7. Revoke old keys; enforce app-container provider egress restrictions; document gateway dependency and failure UX.

No hardcoded deployment percentages or observation duration are prescribed without traffic/operations context. Low-traffic local installs can use named test users and explicit test cases rather than misleading canary percentages.

## 5. Persistent state migration

If current gateway has state, inventory and back up users, keys (hashed where supported), alias configuration, budgets, usage and audit records. Never dump plaintext keys into Markdown. Recreate scoped app keys securely if safe export is unsupported; consumers get rotated credentials through secret channels.

Run schema upgrades in staging with a restored backup and pinned binary version. Verify older binary compatibility before planning rollback. If database schema cannot downgrade, use compatible forward fix or backup restore plus deliberate handling of usage/key changes since backup; do not blindly restart old image against new schema.

## 6. Release acceptance checklist

- [ ] Exact repository/runtime/license and version recorded; no name-based assumptions.
- [ ] Separate app keys, restricted aliases and isolated admin plane.
- [ ] Provider credentials only in gateway secret boundary.
- [ ] Both apps pass streaming, cancellation, error and quota contract tests.
- [ ] Approved model capability/fallback mapping; no silent schema loss.
- [ ] App identities cannot spoof another app/user outside defined trust scope.
- [ ] Request metadata visible; prompt logging off by default; secrets absent.
- [ ] Partial stream does not trigger hidden completion replay.
- [ ] Budget/rate/concurrency controls match documented support and licensing.
- [ ] Backup/restore, key rotation/revocation and gateway outage drill pass.
- [ ] Terminal charts and StratLab existing-data research work during gateway outage.

## 7. Rollback and exclusions

Rollback uses the previous secure gateway image/config and compatible persistence or a controlled restore. Keep app API contract stable. If gateway cannot safely serve requests, disable AI with a clear message; do not silently restore direct-provider secrets in application code.

Do not move strategy validation, chart-context construction, Smart Money collectors, user database ownership, or live execution into Literoute. Do not create a custom key/billing/routing implementation when a verified supported native mechanism already satisfies requirements.


---

# Shared reference (identical in all three plans)

## 3. Feature and data ownership matrix

All target allocations are PROPOSED. Inventory actual code before removing anything.

| Feature / data | Canonical owner | Other platform behavior |
|---|---|---|
| Interactive charts, layouts, drawings, replay | Terminal | StratLab deep-links or optional embeds |
| Watchlists, live market search, screeners, heatmaps | Terminal | StratLab retains saved research-universe definitions |
| News, options, market calendar and market dashboards | Terminal | StratLab may ingest versioned historical inputs when justified |
| Smart Money live wallets, positions, flows, derivatives radar, funding/OI views | Terminal | StratLab imports point-in-time snapshots for research |
| Smart Money wallet discovery and live ranking | Terminal | StratLab owns unbiased ranking evaluation and historical cohorts |
| Smart Money historical observations / raw source records | Terminal live store and immutable export | StratLab owns imported immutable research snapshots |
| Smart Money signal definitions | Portable versioned pure package | Terminal evaluates live; StratLab evaluates historically |
| Smart Money live alert rules and delivery state | Terminal | StratLab consumes captured events only |
| Signal research metrics, forward performance, backtests | StratLab | Terminal displays summaries/links |
| Strategies, versions, optimization, walk-forward tests | StratLab | Terminal opens artifacts, does not reimplement quant engine |
| Strategy drafts generated by AI | StratLab | Terminal passes authorized context through a research action |
| Research datasets and provenance | StratLab | Terminal links to frozen research dataset identifiers |
| Live provider connections and operational quote cache | Terminal | StratLab uses explicit capture API or supported offline import |
| Risk models, research journal, paper-simulation ledger if present | StratLab | Terminal may offer links or read-only summaries |
| Live execution / real orders | None added | Separate approved project; no inference-to-execution path |
| App chat history, context selection, system prompts, tools | Respective app | Gateway receives only authorized minimum request content |
| AI model credentials, routing, provider retries, usage, limits | Literoute | App backends use scoped non-admin service credentials |
| Identity | Shared issuer if multi-user deployment warrants it | Each backend validates tokens and enforces local resource access |
| App settings | Respective app | Literoute settings contain AI infrastructure only |

A common market-data contract is necessary; a new market-data microservice is not necessary now. Terminal owns live adapters by default. Keep StratLab's existing acquisition path until parity and independence requirements are tested. If scheduled research must operate while Terminal is stopped, package reusable adapters as a library or move collection to a separately deployable worker later. Do not call duplicate caches a single source of truth.

## 5. Contracts to freeze before migrations

### Instrument and bar semantics
- Instrument identity: instrumentId, assetClass, venue, providerSymbols, quoteCurrency, priceScale, quantityScale. Distinguish spot, perpetual, futures, equity, and chain/token contract identity.
- Do not use symbol text alone as a primary key; kPEPE/PEPE, exchange suffixes, multipliers, and stock/crypto collisions require explicit mapping.
- Store instants as RFC3339 UTC; chart bridge explicitly uses epoch SECONDS. Convert only at adapters and test milliseconds rejection.
- Bars state interval, open/close-time meaning, calendar, exchange timezone, session scope, adjustments, final/partial status, provider and retrieval time.
- Snapshot identity includes revision/content digest, provider, requested/actual range, gaps, transformations, and synthetic status.
- Signal identity includes sourceEventId, instrumentId, observedAt, availableAt, optional eventTime, algorithmVersion, rawSourceRef, revision, and confidence semantics.
- Historical evaluation filters availableAt <= decisionTime, not merely eventTime <= decisionTime. Revised wallet labels and backfilled observations must not leak into historical tests.

### Cross-platform links and events
Proposed routes, subject to inventory:
- Terminal canonical URL /workspace?instrumentId=...&tf=...&at=...&signalId=...
- StratLab /research/strategies/:id, /research/backtests/:id, /research/datasets/:id
- Preserve existing Terminal ?s=...&tf=...&t=<unixSec> parser as compatibility adapter.
- Return links use allowlisted app-relative locations; never arbitrary external redirect URLs.
- Bridge envelope: {version:1, requestId, type, payload}; validate origin AND event.source, validate payload, bound message size and marker count, send to exact target origin.
- Persistent events have eventId, eventType, schemaVersion, aggregateId, occurredAt, availableAt and payload. Consumers deduplicate; reconnect uses cursor/resync. Do not promise exactly-once delivery.

### AI contract
Proposed baseline: POST /v1/chat/completions, OpenAI-compatible subset. Alias names such as terminal-assistant and research-assistant are PROPOSED, not existing model IDs.
- App backend constructs messages and supplies a policy-approved alias, stream flag, bounded output, and supported capabilities.
- Authenticate with separate Terminal and StratLab keys; user attribution is backend-derived, never trusted from browser-supplied headers.
- Gateway returns request ID, selected model identity where supported, usage, and standard errors. Define and test supported fields before relying on structured outputs or tools.
- Gateway owns provider retry/fallback. App client does not retry POST automatically. Never replay a partially delivered completion transparently.
- Chat history is app-owned. Gateway logging defaults to metadata only; prompt/response retention requires explicit policy and access controls.
- App-local tools are authenticated and authorized separately. Model output never grants permission to access another user's strategy or trigger execution.

## 6. Shared identity and security

Near term: same-origin reverse proxy routes /terminal and /research if both support base paths; otherwise separate origins with explicit allowlists. First verify asset paths, WebSocket/SSE handling, callback URLs and cookie scope. Do not force subpath hosting without tests.

For multi-user use a standard issuer with audience-scoped credentials or backend session integration; do not copy auth databases or assume Terminal user 1 equals StratLab user 1. Map stable subject identifiers explicitly. Service identity authorizes the app; per-user context authorizes each resource. A broad service token is not user authorization.

For local-only mode keep loopback binding, Origin/Host validation, CSRF defenses for cookie-authenticated mutations, and explicit local sessions. Loopback and Docker source IP are not reliable identity. Configure trusted proxies, never blindly trust X-Forwarded-For. No secrets in URL, browser storage, logs, or Markdown.

## 7. Data migration protocol (required for Smart Money)

1. Inventory source tables/files, collectors, timers, identifiers, per-user ownership, secrets and retention. Record schema version and row counts.
2. Take encrypted backup, test restore, record source checkpoint and schema digest. Do not migrate unknown ownership to a default admin.
3. Dry-run an idempotent copier into isolated destination staging. Preserve IDs and timestamp semantics; maintain an explicit mapping table if changes are necessary.
4. Reconcile counts by entity/date/tenant, key uniqueness, orphan checks and canonical content hashes. Record rejected records separately with reasons; no silent drops.
5. Shadow-read destination; compare actual response payloads. Keep source the only writer during shadowing. Dry runs must disable collectors and alert deliveries.
6. Cutover: enter maintenance window or use a validated durable delta stream; stop source collectors/writes, drain/checkpoint, copy final delta, reconcile and acquire destination ownership fence.
7. Enable destination writer/collector, change routing flags, run probes. Suppress duplicate notifications using sourceEventId plus delivery idempotency records.
8. Leave source read-only until acceptance window ends. Do not dual-write by default.
9. Rollback before new writes: switch routing and restart source after ownership transfer. After destination writes: freeze both sides, export and reconcile delta back to source using tested reverse migration, then transfer fence. Never restart a stale source database blindly.
10. Delete source tables only after backup retention, explicit sign-off and documented reverse-sync/restore rehearsal.

## 10. Instructions for the implementation AI

Read this file and the matching platform plan. First produce a SOURCE_INVENTORY.md containing checkout SHA, exact paths, routes/methods/auth classifications, job/collector entry points, schema versions and test results. Never mark historical findings verified without locating and testing current code. Discover all existing feature flags and reuse safe ones; proposed names in these plans are illustrative.

Implement one bounded PR at a time with: preconditions, changed files, migration commands, automated tests, observable acceptance criteria and rollback. Use actual package scripts and runtime versions from the checkout, not guessed commands. Separate security/data behavior changes from structural movement. Do not change the quant algorithm, OAuth behavior, updater target, data schema and framework in one PR.

If source contradicts this proposal, document the conflict and adjust implementation without violating ownership/security invariants. Stop for missing Literoute identity, unknown tenant mapping, unrecoverable data, or ambiguous synthetic provenance. Never invent file contents or pretend unavailable tests passed.
