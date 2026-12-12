FROM oven/bun:1.3.11 AS ui-build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/sip-gateway/package.json apps/sip-gateway/
COPY apps/web-dialer/package.json apps/web-dialer/
COPY apps/voice-api/package.json apps/voice-api/
RUN bun install --frozen-lockfile
COPY packages/protocol packages/protocol
COPY apps/voice-api apps/voice-api
RUN bun run --cwd apps/voice-api build

FROM oven/bun:1.3.11
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/sip-gateway/package.json apps/sip-gateway/
COPY apps/web-dialer/package.json apps/web-dialer/
COPY apps/voice-api/package.json apps/voice-api/
RUN bun install --frozen-lockfile --production
COPY packages/protocol packages/protocol
COPY apps/voice-api/src apps/voice-api/src
COPY --from=ui-build /app/apps/voice-api/dist-ui apps/voice-api/dist-ui
ENV VOICE_API_HOST=0.0.0.0 VOICE_API_PORT=8089 GATEWAY_URL=http://127.0.0.1:8087 \
    VOICE_API_DB_PATH=/app/data/voice-api.db RECORDINGS_DIR=/app/data/recordings \
    UI_DIST_DIR=/app/apps/voice-api/dist-ui
EXPOSE 8089
RUN install -d -o bun -g bun -m 0700 /app/data /app/data/recordings
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:8089/v1/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"
CMD ["bun", "run", "apps/voice-api/src/index.ts"]
