#!/usr/bin/env node
// Standalone container HEALTHCHECK probe for GET /healthz (a real file, not an
// inline one-liner, because Quadlet's HealthCmd= parsing mangles nested quotes).
fetch("http://localhost:8080/healthz", { signal: AbortSignal.timeout(5000) })
  .then((res) => process.exit(res.ok ? 0 : 1))
  .catch(() => process.exit(1));
