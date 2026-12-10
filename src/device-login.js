/**
 * Abacus.AI device-code sign-in, driven over HTTP instead of a terminal.
 *
 * `abacusai auth login` needs an interactive terminal and ends in a keystore
 * bound to the machine, so the proxy does what the CLI does itself (measured
 * in haex-vault specs/096-abacus-delegate research, sections 3 and 12):
 *
 *   1. POST /api/_authenticateDeviceForCodeLlm {email, deviceId}
 *        -> result.{verificationUri, userCode, pollingInterval, expiresIn}
 *   2. the user opens verificationUri and confirms userCode in the browser
 *   3. POST /api/_pollDeviceCode {userCode}, every pollingInterval seconds;
 *      result.deviceCode appears once confirmed. Before that the service still
 *      answers `success: true` (only chatWebUrl), so "no deviceCode" — never
 *      `success` — means "not confirmed yet".
 *
 * The deviceCode is the credential: `CODELLM_DEVICE_CODE=<deviceCode>` signs
 * the CLI in. It is kept in one 0600 file and never leaves the proxy.
 * Both endpoints are private and undocumented; a change on the vendor's side
 * shows up as an `error` state with a specific message, not as a hang.
 *
 *   IDLE ──start(email)──► AWAITING_CONFIRMATION ──deviceCode──► DONE
 *     ▲                          │ expired / HTTP error
 *     └──────reset()──────── ERROR
 */
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

export const States = Object.freeze({
  IDLE: "idle",
  AWAITING_CONFIRMATION: "awaiting-confirmation",
  DONE: "done",
  ERROR: "error",
});

const DEFAULT_BASE_URL = "https://apps.abacus.ai";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_WAIT_SECONDS = 600;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class LoginError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.dataDir  Directory that holds `device-code` (0600).
 * @param {string} [deps.baseUrl]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {() => number} [deps.now]
 * @param {(fn: () => void, ms: number) => any} [deps.schedule]
 */
export function createDeviceLogin({
  dataDir,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
  now = Date.now,
  schedule = (fn, ms) => setTimeout(fn, ms).unref?.() ?? undefined,
}) {
  const codeFile = path.join(dataDir, "device-code");
  const origin = baseUrl.replace(/\/$/, "");

  let state = States.IDLE;
  let email = null;
  let verificationUri = null;
  let userCode = null;
  let startedAt = null;
  let expiresAt = null;
  let errorMessage = null;
  // Bumped by reset/logout/start so a poll that was already in flight cannot
  // write its result into a newer flow.
  let generation = 0;

  async function post(endpoint, body) {
    let res;
    try {
      res = await fetchImpl(`${origin}/api/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LoginError("Abacus.AI nicht erreichbar.");
    }
    if (!res.ok) throw new LoginError(`Abacus.AI antwortete mit HTTP ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new LoginError("Abacus.AI lieferte keine gültige Antwort.");
    }
  }

  async function writeDeviceCode(code) {
    await fsp.mkdir(dataDir, { recursive: true });
    const tmp = `${codeFile}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, `${code}\n`, { mode: 0o600 });
    await fsp.rename(tmp, codeFile);
  }

  function fail(gen, message) {
    if (gen !== generation) return;
    state = States.ERROR;
    errorMessage = message;
  }

  async function pollOnce(gen, intervalMs) {
    if (gen !== generation || state !== States.AWAITING_CONFIRMATION) return;
    if (now() >= expiresAt) return fail(gen, "Der Code ist abgelaufen. Login neu starten.");
    try {
      const res = await post("_pollDeviceCode", { userCode });
      const deviceCode = res?.result?.deviceCode;
      if (typeof deviceCode === "string" && deviceCode) {
        await writeDeviceCode(deviceCode);
        if (gen !== generation) return;
        state = States.DONE;
        return;
      }
    } catch (err) {
      // A transient outage must not abort a flow the user is confirming in
      // the browser right now; the expiry deadline bounds the retrying.
      if (!(err instanceof LoginError)) return fail(gen, "Login fehlgeschlagen.");
    }
    schedule(() => pollOnce(gen, intervalMs), intervalMs);
  }

  return {
    async start(rawEmail) {
      const address = String(rawEmail ?? "").trim();
      if (!EMAIL_RE.test(address)) throw new LoginError("Gültige E-Mail-Adresse erforderlich.", 400);
      const gen = ++generation;
      // `deviceId` is a fresh random id per connect: nothing that identifies
      // the host reaches the vendor (one new device registration per connect).
      const res = await post("_authenticateDeviceForCodeLlm", { email: address, deviceId: randomUUID() });
      const r = res?.result;
      if (!res?.success || !r?.verificationUri || !r?.userCode) {
        throw new LoginError("Abacus.AI hat keinen Anmelde-Code geliefert (E-Mail unbekannt?).");
      }
      if (gen !== generation) throw new LoginError("Login wurde abgebrochen.", 409);
      const waitSeconds = Math.min(Number(r.expiresIn) > 0 ? Number(r.expiresIn) : MAX_WAIT_SECONDS, MAX_WAIT_SECONDS);
      const intervalMs = Math.max(1, Number(r.pollingInterval) || 5) * 1000;
      state = States.AWAITING_CONFIRMATION;
      email = address;
      verificationUri = String(r.verificationUri);
      userCode = String(r.userCode);
      startedAt = now();
      expiresAt = startedAt + waitSeconds * 1000;
      errorMessage = null;
      schedule(() => pollOnce(gen, intervalMs), intervalMs);
      return this.snapshot();
    },

    snapshot() {
      return {
        state,
        email,
        verificationUri: state === States.AWAITING_CONFIRMATION ? verificationUri : null,
        userCode: state === States.AWAITING_CONFIRMATION ? userCode : null,
        errorMessage: state === States.ERROR ? errorMessage : null,
        startedAt,
        expiresAt: state === States.AWAITING_CONFIRMATION ? expiresAt : null,
      };
    },

    /** Abort a running flow; a stored login stays. */
    reset() {
      generation++;
      state = States.IDLE;
      email = verificationUri = userCode = startedAt = expiresAt = errorMessage = null;
    },

    /** Abort a running flow and delete the stored login. */
    async logout() {
      this.reset();
      await fsp.rm(codeFile, { force: true });
    },

    async readDeviceCode() {
      try {
        return (await fsp.readFile(codeFile, "utf8")).trim();
      } catch {
        return "";
      }
    },
  };
}
