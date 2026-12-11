# Literoute Gateway — Backend Integration Contract (v1)

This contract governs how **Terminal** and **StratLab** backend services call the Literoute AI Gateway. Browsers must never hold gateway keys or call the gateway directly.

## 1. Endpoints & Ports
- **Inference Surface**: Dedicated proxy listener (default uncommon port `18440`, or staging URL). Exposes ONLY `/health/live`, `/health/ready`, `/v1/models`, `/v1/chat/completions`, and `/v1/messages`.
- **Admin Surface**: Isolated on `127.0.0.1:18430` (loopback-only in Docker) behind `GATEWAY_ADMIN_TOKEN`. Inference keys receive `403` on admin routes.

## 2. Authentication & Per-User Attribution
- Authenticate with `Authorization: Bearer <SCOPED_APP_KEY>` (`lgw_...`). Separate non-admin keys are issued per app and environment (`terminal-staging`, `terminal-production`, `stratlab-staging`, `stratlab-production`).
- **End-User Attribution**: Only authenticated app backends whose key has `allowUserAttribution: true` may pass `X-App-User-Id: <user_id>` (matching `/^[a-zA-Z0-9._@-]{1,128}$/`). The gateway namespaces this server-side as `<appId>:<environment>:<user_id>`.
- All client-supplied identity headers (`X-User-Id`, `X-Forwarded-User`, `X-Remote-User`, `X-End-User`, `X-Auth-User`) are discarded and never forwarded upstream.
- Request-supplied upstream overrides (`base_url`, `api_base`, `api_key`, `custom_llm_provider`, `extra_headers`) are rejected with `400 forbidden_upstream_override`.

## 3. Approved Aliases & Capability Guarantees
| Alias | Consumer | Privacy Class | Max Context | Max Output | Capabilities |
| :--- | :--- | :--- | ---: | ---: | :--- |
| `terminal-assistant` | Terminal | `private-no-cache` | 128,000 | 4,096 | `streaming`, `tools`, `structured_output` |
| `research-assistant` | StratLab | `private-no-cache` | 200,000 | 8,192 | `streaming`, `tools`, `structured_output` |

- **No Raw Model Bypass**: Scoped keys may only invoke aliases in their allowlist; raw `provider/model` strings return `403 alias_not_allowed`.
- **Capability-Preserving Fallback**: When a request includes `tools` or `response_format` (`json_object` / `json_schema`), fallback targets that do not support those capabilities are skipped automatically. If no eligible target supports the requested capability, the gateway returns `400 unsupported_capability` rather than silently dropping schemas or tools.
- **Private No-Cache**: Both aliases enforce `privacyClass: private-no-cache` (never served from shared semantic response cache) and strict target lists (never auto-escalated to unapproved community pools).

## 4. Streaming, Retries & Cancellation
- **Gateway-Only Retries**: Bounded transient retries (`429`/`502`/`503`/`504`) run inside the gateway within a single deadline. **Clients MUST NOT retry `POST /v1/chat/completions`** (enforced in `packages/literoute-client/index.ts`).
- **No Replay After First Chunk**: Once the first SSE chunk is written to the client, the gateway never retries or falls back. Mid-stream upstream failures emit `event: error\ndata: {"error":...}\n\n` and close cleanly.
- **SSE Integrity**: Real upstream SSE streaming preserves UTF-8 across arbitrary byte chunks, `delta.tool_calls` (including chunked JSON arguments), `finish_reason`, and final `usage`.
- **Cancellation Propagation**: Closing the HTTP stream or aborting `AbortSignal` immediately aborts the upstream provider fetch/reader and records `cancelled: true` and `residualBillingPossible: true` in audit logs.

## 5. Error Codes
| HTTP | `error.code` | Meaning |
| :--- | :--- | :--- |
| `400` | `forbidden_upstream_override` / `output_limit_exceeded` / `unsupported_capability` | Invalid request or unsupported capability |
| `401` | `invalid_api_key` / `key_revoked` / `key_expired` | Missing, invalid, revoked, or expired key |
| `402` | `budget_exceeded` | Hard daily or monthly spend cap reached |
| `403` | `alias_not_allowed` | Key attempted unauthorized alias or raw provider/model |
| `413` | `payload_too_large` / `context_length_exceeded` | Body byte limit or context limit exceeded |
| `429` | `rate_limit_error` | RPM, TPM, per-user RPM, or concurrency limit hit (see `Retry-After`) |
| `503` | `upstream_exhausted` | All eligible capable providers failed or circuit-open |

## 6. Reference Client & OpenAPI Spec
- OpenAPI 3.1.0 spec: `contract/openapi.yaml`
- Zero-dependency TypeScript client: `packages/literoute-client/index.ts`
