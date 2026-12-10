# syntax=docker/dockerfile:1.7
#
# Image:  ghcr.io/haexhub/haex-abacus-proxy:<tag>
# Runs:   `node src/server.js` listening on :8080
#
# OpenAI-compatible proxy around the Abacus.AI CLI. The CLI is installed from
# the vendor's release host and checked against a pinned SHA-256 (the vendor's
# own install.sh verifies nothing). Only linux-x64 (AVX2) is pinned: that is
# the build that was measured (haex-vault specs/096-abacus-delegate research).
# Bump ABACUS_VERSION and ABACUS_SHA256 together, after checking the vendor's
# Sigstore bundle (see that research, section 1).

FROM node:22-bookworm-slim

ARG TARGETARCH
ARG ABACUS_VERSION=2.10.23
ARG ABACUS_SHA256=9523013ea09211bb6dd4bdf60704ffa577e0c31e17e4879d0310fb3883fa7afc

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl tini \
 && rm -rf /var/lib/apt/lists/*

RUN if [ "$TARGETARCH" != "amd64" ]; then \
      echo "unsupported TARGETARCH: $TARGETARCH (only linux-x64 of the Abacus CLI is pinned)" >&2; exit 1; \
    fi \
 && curl -fsSL -o /tmp/abacusai.tar.gz \
      "https://static.abacus.ai/cli/releases/${ABACUS_VERSION}/abacusai-linux-x64.tar.gz" \
 && echo "${ABACUS_SHA256}  /tmp/abacusai.tar.gz" | sha256sum -c - \
 && mkdir -p /opt/abacusai \
 && tar -xzf /tmp/abacusai.tar.gz -C /opt/abacusai ./abacusai \
 && ln -s /opt/abacusai/abacusai /usr/local/bin/abacusai \
 && rm /tmp/abacusai.tar.gz

WORKDIR /app
COPY package.json ./
COPY src/ ./src/

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    ABACUS_PROXY_DATA=/data \
    ABACUS_AUTO_UPDATE=off
EXPOSE 8080
VOLUME /data

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
