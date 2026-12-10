import http from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkBearer, extractBearer } from "./setup-auth.js";
import { createDeviceLogin, LoginError } from "./device-login.js";
import { HttpError, readAccount, runAbacus } from "./cli-run.js";
import { buildPrompt, extractJson, toChatCompletion } from "./openai-format.js";

// Ids the CLI itself uses (haex-vault research §12/§14), not the RouteLLM API
// ids. Override with PROXY_MODELS (comma separated) when the account differs.
const DEFAULT_MODELS = [
  "ROUTE_LLM",
  "ROUTE_LLM_LOW",
  "CLAUDE_V5_5_OPUS",
  "CLAUDE_V5_5_SONNET",
  "GEMINI_3_8_FLASH_THINKING",
  "KIMI_K3",
  "DEEPSEEK_V4_1_FLASH",
];
const BODY_LIMIT = 20 * 1024 * 1024;
const ACCOUNT_CACHE_MS = 60_000;

class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
  }
  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active--;
  }
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function sendError(res, err) {
  const status = err instanceof HttpError || err instanceof LoginError ? err.status : 500;
  const message = status === 500 ? "Interner Fehler." : err.message;
  if (status === 500) console.error("[abacus-proxy] unhandled", err);
  send(res, status, { error: { message, type: "proxy_error", code: err.code ?? "error" } });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "Anfrage zu groß.", "body_too_large");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Ungültiges JSON.", "invalid_json");
  }
}

export function createServer({
  dataDir,
  bin = "abacusai",
  setupToken = "",
  apiKey = "",
  models = DEFAULT_MODELS,
  concurrency = 2,
  timeoutMs = 180_000,
  login = createDeviceLogin({ dataDir, baseUrl: process.env.ABACUS_BASE_URL || undefined }),
  run = runAbacus,
  account = readAccount,
}) {
  const gate = new Semaphore(concurrency);
  let accountCache = { at: 0, code: "", value: null };

  async function cachedAccount(deviceCode) {
    if (accountCache.code === deviceCode && Date.now() - accountCache.at < ACCOUNT_CACHE_MS) return accountCache.value;
    const value = await account({ bin, dataDir, deviceCode });
    accountCache = { at: Date.now(), code: deviceCode, value };
    return value;
  }

  async function handleChat(req, res) {
    const body = await readJson(req);
    if (body.stream) throw new HttpError(400, "Streaming wird nicht unterstützt.", "stream_unsupported");
    if (!Array.isArray(body.messages) || !body.messages.length) throw new HttpError(400, "messages fehlt.", "invalid_request");
    const model = typeof body.model === "string" && body.model ? body.model : models[0];
    const { prompt, wantsJson, imagesOmitted } = buildPrompt(body);
    if (imagesOmitted) console.warn(`[abacus-proxy] ${imagesOmitted} image part(s) omitted`);
    const deviceCode = await login.readDeviceCode();
    const ac = new AbortController();
    res.on("close", () => !res.writableEnded && ac.abort());
    await gate.acquire();
    let result;
    try {
      result = await run({ bin, dataDir, deviceCode, prompt, model, timeoutMs, signal: ac.signal });
    } finally {
      gate.release();
    }
    let text = result.text;
    if (wantsJson) {
      const json = extractJson(text);
      if (json !== null) text = json;
    }
    if (result.creditsUsed !== null) res.setHeader("x-abacus-credits-used", String(result.creditsUsed));
    send(res, 200, toChatCompletion({ id: `chatcmpl-${randomUUID()}`, model, text, usage: result.usage }));
  }

  async function handleSetup(req, res, pathname) {
    if (!setupToken) throw new HttpError(404, "Not found.", "not_found");
    if (!checkBearer(extractBearer(req), setupToken)) throw new HttpError(401, "Unauthorized.", "unauthorized");
    if (req.method === "GET" && pathname === "/setup/status") {
      const deviceCode = await login.readDeviceCode();
      const acc = deviceCode ? await cachedAccount(deviceCode) : null;
      return send(res, 200, { ...login.snapshot(), loggedIn: !!deviceCode, account: acc });
    }
    if (req.method === "POST" && pathname === "/setup/login") {
      const { email } = await readJson(req);
      return send(res, 200, await login.start(email));
    }
    if (req.method === "POST" && pathname === "/setup/reset") {
      login.reset();
      return send(res, 200, login.snapshot());
    }
    if (req.method === "POST" && pathname === "/setup/logout") {
      await login.logout();
      accountCache = { at: 0, code: "", value: null };
      return send(res, 200, login.snapshot());
    }
    throw new HttpError(404, "Not found.", "not_found");
  }

  return http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? "/", "http://internal");
      if (req.method === "GET" && pathname === "/healthz") return send(res, 200, { ok: true });
      if (pathname.startsWith("/setup/")) return await handleSetup(req, res, pathname);
      if (pathname.startsWith("/v1/") || pathname === "/chat/completions") {
        if (apiKey && !checkBearer(extractBearer(req), apiKey)) throw new HttpError(401, "Unauthorized.", "unauthorized");
        if (req.method === "GET" && pathname === "/v1/models") {
          return send(res, 200, { object: "list", data: models.map((id) => ({ id, object: "model", display_name: id })) });
        }
        if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
          return await handleChat(req, res);
        }
      }
      throw new HttpError(404, "Not found.", "not_found");
    } catch (err) {
      sendError(res, err);
    }
  });
}

function main() {
  const dataDir = path.resolve(process.env.ABACUS_PROXY_DATA || "./data");
  const setupToken = process.env.PROXY_SETUP_TOKEN || "";
  if (setupToken && !/^[A-Za-z0-9._~-]+$/.test(setupToken)) {
    console.error("[abacus-proxy] PROXY_SETUP_TOKEN may only contain A-Z a-z 0-9 . _ ~ -");
    process.exit(1);
  }
  const models = (process.env.PROXY_MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const server = createServer({
    dataDir,
    bin: process.env.ABACUS_BIN || "abacusai",
    setupToken,
    apiKey: process.env.PROXY_API_KEY || "",
    models: models.length ? models : DEFAULT_MODELS,
    concurrency: Math.max(1, Number(process.env.PROXY_CONCURRENCY) || 2),
    timeoutMs: Math.max(10_000, Number(process.env.PROXY_TIMEOUT_MS) || 180_000),
  });
  const port = Number(process.env.PORT) || 8080;
  server.listen(port, process.env.HOST || "0.0.0.0", () => console.log(`[abacus-proxy] listening on :${port}`));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
