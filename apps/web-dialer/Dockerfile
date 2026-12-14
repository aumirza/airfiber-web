FROM oven/bun:1.3.11 AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/sip-gateway/package.json apps/sip-gateway/
COPY apps/web-dialer/package.json apps/web-dialer/
COPY apps/voice-api/package.json apps/voice-api/
RUN bun install --frozen-lockfile
COPY packages/protocol packages/protocol
COPY apps/web-dialer apps/web-dialer
RUN bun run --cwd apps/web-dialer build

FROM node:22-bookworm-slim AS node-runtime

FROM oven/bun:1.3.11
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/sip-gateway/package.json apps/sip-gateway/
COPY apps/web-dialer/package.json apps/web-dialer/
COPY apps/voice-api/package.json apps/voice-api/
RUN bun install --frozen-lockfile --production
COPY --from=build /app/apps/web-dialer/.output ./apps/web-dialer/.output
COPY --from=build /app/apps/web-dialer/server/rtc-worker.cjs /app/apps/web-dialer/rtc-worker.cjs
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
ENV HOST=0.0.0.0 PORT=8088 RTC_WORKER_PATH=/app/apps/web-dialer/rtc-worker.cjs GATEWAY_URL=http://127.0.0.1:8087
EXPOSE 8088
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:8088/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"
CMD ["bun", "run", "apps/web-dialer/.output/server/index.mjs"]
