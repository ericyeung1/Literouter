# LiteGate / Literoute — Pinned Self-Hosted AI Gateway Image (L01 Hardened)
FROM node:22.14.0-alpine3.21 AS builder

WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22.14.0-alpine3.21 AS runner
WORKDIR /app

ENV NODE_ENV=production
# Uncommon high ports by default to avoid conflicts with standard local services
ENV PORT=18430
ENV PROXY_PORT=18440
ENV PROXY_PORT_ENABLED=true
ENV DISABLE_INFERENCE_ON_ADMIN_PORT=true
ENV REQUIRE_ADMIN_AUTH=true
ENV DISABLE_DEMO_KEY=true
ENV LOCK_UPSTREAM_CATALOG=true
ENV TRUSTED_PROXIES=loopback
ENV MAX_REQUEST_BODY_BYTES=2097152
ENV SHUTDOWN_DRAIN_MS=10000
ENV GATEWAY_DATA_DIR=/data

COPY --from=builder /app/package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm install -g tsx@4.21.0

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/src/gateway ./src/gateway
COPY --from=builder /app/scripts ./scripts

RUN mkdir -p /data && chmod 700 /data && chown -R node:node /data /app
USER node

# 18430: Admin Control Plane (loopback/private only)  |  18440: Dedicated Inference Proxy (proxy-only)
EXPOSE 18430 18440

# Readiness never calls upstream/paid models
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:18440/health/ready || exit 1

CMD ["tsx", "server.ts"]
