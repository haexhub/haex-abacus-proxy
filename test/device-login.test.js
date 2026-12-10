import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createDeviceLogin, States } from "../src/device-login.js";
import { tmpDir } from "./helpers.js";

function fakeFetch(handlers) {
  const calls = [];
  const fn = async (url, init) => {
    const endpoint = url.split("/api/")[1];
    const body = JSON.parse(init.body);
    calls.push({ endpoint, body });
    const h = handlers[endpoint];
    const out = typeof h === "function" ? h(body, calls.length) : h;
    return { ok: out.ok ?? true, status: out.status ?? 200, json: async () => out.json };
  };
  fn.calls = calls;
  return fn;
}

function manualScheduler() {
  const queue = [];
  return { schedule: (fn) => queue.push(fn), tick: async () => queue.shift()?.(), size: () => queue.length };
}

test("start -> awaiting -> deviceCode written 0600 -> done", async () => {
  const dir = tmpDir();
  let polls = 0;
  const fetchImpl = fakeFetch({
    _authenticateDeviceForCodeLlm: { json: { success: true, result: { verificationUri: "https://abacus.ai/device", userCode: "ABCD-1234", pollingInterval: 5, expiresIn: 300 } } },
    // Unconfirmed polls answer success:true without a deviceCode.
    _pollDeviceCode: () => (++polls < 2 ? { json: { success: true, result: { chatWebUrl: "x" } } } : { json: { success: true, result: { deviceCode: "SECRET-DC", chatWebUrl: "x" } } }),
  });
  const sched = manualScheduler();
  const login = createDeviceLogin({ dataDir: dir, fetchImpl, schedule: sched.schedule });

  const snap = await login.start("me@example.com");
  assert.equal(snap.state, States.AWAITING_CONFIRMATION);
  assert.equal(snap.userCode, "ABCD-1234");
  assert.equal(fetchImpl.calls[0].body.email, "me@example.com");
  assert.match(fetchImpl.calls[0].body.deviceId, /^[0-9a-f-]{36}$/);

  await sched.tick();
  assert.equal(login.snapshot().state, States.AWAITING_CONFIRMATION);
  await sched.tick();
  assert.equal(login.snapshot().state, States.DONE);
  assert.equal(await login.readDeviceCode(), "SECRET-DC");
  assert.equal(fs.statSync(path.join(dir, "device-code")).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(login.snapshot()).includes("SECRET-DC"), false);
});

test("expired code ends in error", async () => {
  let t = 0;
  const fetchImpl = fakeFetch({
    _authenticateDeviceForCodeLlm: { json: { success: true, result: { verificationUri: "u", userCode: "c", pollingInterval: 1, expiresIn: 10 } } },
    _pollDeviceCode: { json: { success: true, result: {} } },
  });
  const sched = manualScheduler();
  const login = createDeviceLogin({ dataDir: tmpDir(), fetchImpl, schedule: sched.schedule, now: () => t });
  await login.start("me@example.com");
  t = 11_000;
  await sched.tick();
  assert.equal(login.snapshot().state, States.ERROR);
  assert.match(login.snapshot().errorMessage, /abgelaufen/);
});

test("reset cancels the poll; a stale poll cannot finish a newer flow", async () => {
  const dir = tmpDir();
  const fetchImpl = fakeFetch({
    _authenticateDeviceForCodeLlm: { json: { success: true, result: { verificationUri: "u", userCode: "c", pollingInterval: 1, expiresIn: 300 } } },
    _pollDeviceCode: { json: { success: true, result: { deviceCode: "DC" } } },
  });
  const sched = manualScheduler();
  const login = createDeviceLogin({ dataDir: dir, fetchImpl, schedule: sched.schedule });
  await login.start("me@example.com");
  login.reset();
  await sched.tick();
  assert.equal(login.snapshot().state, States.IDLE);
  assert.equal(await login.readDeviceCode(), "");
});

test("logout deletes the stored code", async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "device-code"), "x\n");
  const login = createDeviceLogin({ dataDir: dir, fetchImpl: fakeFetch({}) });
  await login.logout();
  assert.equal(await login.readDeviceCode(), "");
});

test("rejects a bad e-mail and an answer without a code", async () => {
  const login = createDeviceLogin({
    dataDir: tmpDir(),
    fetchImpl: fakeFetch({ _authenticateDeviceForCodeLlm: { json: { success: false } } }),
  });
  await assert.rejects(login.start("nope"), { status: 400 });
  await assert.rejects(login.start("me@example.com"), { status: 502 });
});
