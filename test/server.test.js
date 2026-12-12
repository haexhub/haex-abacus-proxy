import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { runAbacus, buildArgs, buildEnv, settingsFile } from "../src/cli-run.js";
import { fakeCli, tmpDir } from "./helpers.js";

async function listen(opts) {
  const server = createServer({ dataDir: tmpDir(), ...opts });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

const stubLogin = (code = "DC") => ({
  readDeviceCode: async () => code,
  snapshot: () => ({ state: "idle" }),
  start: async (email) => ({ state: "awaiting-confirmation", email }),
  reset() {},
  logout: async () => {},
});

test("chat completion maps a CLI result and cleans json output", async () => {
  let seen;
  const { base, close } = await listen({
    login: stubLogin(),
    run: async (o) => ((seen = o), { text: '```json\n{"ok":true}\n```', usage: { inputTokens: 1, outputTokens: 2 }, creditsUsed: 0.5 }),
  });
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: "ROUTE_LLM_LOW",
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "x", schema: { type: "object" } } },
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-abacus-credits-used"), "0.5");
  const body = await res.json();
  assert.equal(body.choices[0].message.content, '{"ok":true}');
  assert.equal(body.usage.total_tokens, 3);
  assert.equal(seen.model, "ROUTE_LLM_LOW");
  assert.equal(seen.deviceCode, "DC");
  await close();
});

test("upstream failure surfaces its status; streaming is refused", async () => {
  const { base, close } = await listen({
    login: stubLogin(),
    run: async () => {
      const { HttpError } = await import("../src/cli-run.js");
      throw new HttpError(402, "Abacus-Credits erschöpft", "insufficient_quota");
    },
  });
  const post = (b) => fetch(`${base}/v1/chat/completions`, { method: "POST", body: JSON.stringify(b) });
  const r1 = await post({ messages: [{ role: "user", content: "x" }] });
  assert.equal(r1.status, 402);
  assert.equal((await r1.json()).error.code, "insufficient_quota");
  assert.equal((await post({ stream: true, messages: [{ role: "user", content: "x" }] })).status, 400);
  await close();
});

test("setup routes need the bearer; api key guards /v1", async () => {
  const { base, close } = await listen({ login: stubLogin(), setupToken: "tok", apiKey: "key", account: async () => ({ email: "a@b.c" }) });
  assert.equal((await fetch(`${base}/setup/status`)).status, 401);
  const ok = await fetch(`${base}/setup/status`, { headers: { authorization: "Bearer tok" } });
  const body = await ok.json();
  assert.equal(body.loggedIn, true);
  assert.equal(body.account.email, "a@b.c");
  const start = await fetch(`${base}/setup/login`, { method: "POST", headers: { authorization: "Bearer tok" }, body: JSON.stringify({ email: "me@x.de" }) });
  assert.equal((await start.json()).email, "me@x.de");
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);
  const models = await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer key" } });
  assert.ok((await models.json()).data.length > 0);
  await close();
});

test("setup is hidden without PROXY_SETUP_TOKEN", async () => {
  const { base, close } = await listen({ login: stubLogin() });
  assert.equal((await fetch(`${base}/setup/status`)).status, 404);
  await close();
});

test("buildEnv/buildArgs isolate the CLI", () => {
  const env = buildEnv({ dataDir: "/data", deviceCode: "DC", baseEnv: { PATH: "/bin", ABACUS_API_KEY: "leak", HOME: "/root" } });
  assert.equal(env.ABACUS_API_KEY, undefined);
  assert.equal(env.HOME, "/data/home");
  assert.equal(env.CODELLM_DEVICE_CODE, "DC");
  const args = buildArgs({ model: "M", settingsPath: "/s.json" });
  assert.deepEqual(args.slice(0, 3), ["-p", "--permission-mode", "plan"]);
  assert.ok(args.includes("--no-agents-md") && args.includes("--disallowed-tools"));
  assert.deepEqual(args.slice(-2), ["--model", "M"]);
  const denied = args[args.indexOf("--disallowed-tools") + 1].split(",");
  for (const tool of ["scrape_url_content", "web_search_text_only", "activate_connector_tools", "publish_artifact", "bash", "file_write"]) {
    assert.ok(denied.includes(tool), `${tool} must be denied`);
  }
  assert.ok(JSON.parse(settingsFile()).permissions.deny.includes("scrape_url_content"));
});

test("runAbacus against a stub CLI: success, not_authenticated, is_error", async () => {
  const dataDir = tmpDir();
  const bin = fakeCli(tmpDir(), `cat >/dev/null; echo '{"type":"result","is_error":false,"result":"pong","token_usage":{"inputTokens":2,"outputTokens":1},"credits_used":0.2}'`);
  const ok = await runAbacus({ bin, dataDir, deviceCode: "DC", prompt: "ping", model: "M" });
  assert.equal(ok.text, "pong");
  assert.equal(ok.creditsUsed, 0.2);

  const noAuth = fakeCli(tmpDir(), `cat >/dev/null; echo '{"type":"result","is_error":true,"result":""}'; echo '{"type":"fatal","reason":"not_authenticated","message":"x"}' >&2; exit 1`);
  await assert.rejects(runAbacus({ bin: noAuth, dataDir, deviceCode: "DC", prompt: "p" }), { status: 401, code: "not_authenticated" });

  const quota = fakeCli(tmpDir(), `cat >/dev/null; echo '{"type":"result","is_error":true,"result":"Insufficient credits"}'; exit 1`);
  await assert.rejects(runAbacus({ bin: quota, dataDir, deviceCode: "DC", prompt: "p" }), { status: 402 });

  await assert.rejects(runAbacus({ bin, dataDir, deviceCode: "", prompt: "p" }), { status: 401 });
});

test("runAbacus maps the daily usage limit (exit 0, empty result, [error] on stderr) to 429", async () => {
  const dataDir = tmpDir();
  const limit = fakeCli(
    tmpDir(),
    `cat >/dev/null; echo '{"type":"result","subtype":"success","is_error":false,"result":"","errors":[]}'; echo "[error] You've reached today's usage limit for included models. It resets in about 2 hours, or buy credits to keep going now." >&2`,
  );
  await assert.rejects(runAbacus({ bin: limit, dataDir, deviceCode: "DC", prompt: "p" }), (err) => {
    assert.equal(err.status, 429);
    assert.equal(err.code, "usage_limit_reached");
    assert.match(err.message, /resets in about 2 hours/);
    return true;
  });

  // An empty answer without an error line stays a normal (empty) completion.
  const empty = fakeCli(tmpDir(), `cat >/dev/null; echo '{"type":"result","is_error":false,"result":""}'`);
  const ok = await runAbacus({ bin: empty, dataDir, deviceCode: "DC", prompt: "p" });
  assert.equal(ok.text, "");

  // A non-empty answer is not turned into a failure by an unrelated [error] line.
  const noisy = fakeCli(tmpDir(), `cat >/dev/null; echo '{"type":"result","is_error":false,"result":"pong"}'; echo "[error] something unrelated" >&2`);
  assert.equal((await runAbacus({ bin: noisy, dataDir, deviceCode: "DC", prompt: "p" })).text, "pong");
});

test("the prompt reaches the CLI on stdin and the secret only via env", async () => {
  const dataDir = tmpDir();
  const bin = fakeCli(tmpDir(), `p=$(cat); printf '{"type":"result","is_error":false,"result":"%s|%s"}' "$p" "$CODELLM_DEVICE_CODE"`);
  const out = await runAbacus({ bin, dataDir, deviceCode: "DC9", prompt: "hello" });
  assert.equal(out.text, "hello|DC9");
});

test("timeout kills a hanging CLI", async () => {
  const bin = fakeCli(tmpDir(), `sleep 30`);
  await assert.rejects(runAbacus({ bin, dataDir: tmpDir(), deviceCode: "DC", prompt: "p", timeoutMs: 200 }), { status: 504 });
});
