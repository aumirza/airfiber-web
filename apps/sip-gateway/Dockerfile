FROM oven/bun:1.3.11 AS sip-build
RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates git make gcc g++ pkg-config libssl-dev libasound2-dev \
  libopencore-amrnb-dev libopencore-amrwb-dev libvo-amrwbenc-dev \
  libopus-dev libsrtp2-dev libspeex-dev libspeexdsp-dev libuuid1 uuid-dev \
  nlohmann-json3-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /opt
RUN git clone --depth 1 --branch 2.17 https://github.com/pjsip/pjproject.git
COPY native/pjsua-instance-contact.patch /opt/pjsua-instance-contact.patch
WORKDIR /opt/pjproject
RUN git apply /opt/pjsua-instance-contact.patch
RUN ./configure --disable-video --with-opencore-amr=/usr > /tmp/configure.log \
  && grep -E 'AMR-NB support enabled|AMR-WB support enabled' /tmp/configure.log \
  && make dep && make -j2 && make install
COPY native/sip_bridge.cpp /opt/sip_bridge.cpp
RUN g++ -std=c++17 -O2 /opt/sip_bridge.cpp -o /usr/local/bin/sip_bridge \
  $(pkg-config --cflags --libs --static libpjproject) -pthread

FROM oven/bun:1.3.11
RUN apt-get update && apt-get install -y --no-install-recommends \
  libssl3 libasound2 libopencore-amrnb0 libopencore-amrwb0 libvo-amrwbenc0 \
  libopus0 libsrtp2-1 libspeex1 libspeexdsp1 libuuid1 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/sip-gateway/package.json apps/sip-gateway/
COPY apps/web-dialer/package.json apps/web-dialer/
COPY apps/voice-api/package.json apps/voice-api/
RUN bun install --frozen-lockfile --production
COPY packages/protocol packages/protocol
COPY apps/sip-gateway apps/sip-gateway
COPY --from=sip-build /usr/local/bin/sip_bridge /usr/local/bin/sip_bridge
ENV GATEWAY_HOST=0.0.0.0 GATEWAY_PORT=8087 CALL_HISTORY_PATH=/app/data/call-history.json
EXPOSE 8087
RUN install -d -o bun -g bun -m 0700 /app/data
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:8087/internal/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"
CMD ["bun", "run", "apps/sip-gateway/src/index.ts"]
