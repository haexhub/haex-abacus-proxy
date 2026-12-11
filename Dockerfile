# syntax=docker/dockerfile:1.7
#
# Image:  ghcr.io/haexhub/haex-abacus-proxy:<tag>
# Runs:   `node src/server.js` listening on :8080
#
# OpenAI-compatible proxy around the Abacus.AI CLI. The CLI is installed from
# the vendor's release host and checked against a pinned SHA-256 (the vendor's
# own install.sh verifies nothing). linux-x64 (AVX2) and linux-arm64 are
# pinned (haex-vault specs/096-abacus-delegate research; production runs on
# arm64). Bump ABACUS_VERSION and both hashes together, after checking the
# vendor's Sigstore bundle (see that research, section 1).

FROM node:22-bookworm-slim

ARG TARGETARCH
ARG ABACUS_VERSION=2.10.23
ARG ABACUS_SHA256_AMD64=9523013ea09211bb6dd4bdf60704ffa577e0c31e17e4879d0310fb3883fa7afc
ARG ABACUS_SHA256_ARM64=0b7a06da1eef368264b0ba684e20e4276b0568cc33161c1c97aef4497c444b17

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl tini \
 && rm -rf /var/lib/apt/lists/*

RUN case "$TARGETARCH" in \
      amd64) CLI_ARCH=x64;   CLI_SHA="$ABACUS_SHA256_AMD64" ;; \
      arm64) CLI_ARCH=arm64; CLI_SHA="$ABACUS_SHA256_ARM64" ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/abacusai.tar.gz \
      "https://static.abacus.ai/cli/releases/${ABACUS_VERSION}/abacusai-linux-${CLI_ARCH}.tar.gz" \
 && echo "${CLI_SHA}  /tmp/abacusai.tar.gz" | sha256sum -c - \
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
