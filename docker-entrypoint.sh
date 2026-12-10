#!/bin/sh
# A fresh named volume is created root:root 0755 — unwritable for the
# non-root `node` user the proxy runs as. Fix ownership before dropping
# privileges so the sign-in (device code) and the CLI's home can be written.
set -e

if [ -n "$ABACUS_PROXY_DATA" ] && [ -d "$ABACUS_PROXY_DATA" ]; then
  chown -R node:node "$ABACUS_PROXY_DATA" 2>/dev/null || true
fi

exec su -s /bin/sh node -c "exec $*"
