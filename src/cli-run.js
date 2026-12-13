/**
 * Runs `abacusai -p` once per request and turns the outcome into a result or an
 * HttpError. Isolation follows haex-vault's measurements (specs/096-abacus-
 * delegate research, section 4): an empty environment plus the few variables
 * that move every file the CLI writes below the proxy's data directory.
 */
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export class HttpError extends Error {
  constructor(status, message, code = "upstream_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The proxy is a text backend, so every tool is denied. MEASURED LIMIT (CLI
// 2.10.23): this only stops the CLI's LOCAL tools (bash, file_*, grep, glob).
// Tools that run on Abacus' servers (scrape_url_content, web_search_text_only,
// get_user_identity, activate_connector_tools, perform_subtask_*) ignore both
// `deny *` and --disallowed-tools by name; the CLI has no switch for them.
// Treat prompt text as able to reach the web and the account's connectors —
// see README "Security". The native names are still listed (belt and braces).
export const DEFAULT_DISALLOWED_TOOLS = [
  // Names as declared by the CLI (2.10.23), from its own tool list.
  "bash", "grep", "glob", "file_read", "batch_file_read", "file_write",
  "file_str_replace", "todo_write", "web_search_text_only", "scrape_url_content",
  "perform_subtask_explore", "perform_subtask_plan", "perform_subtask_general_purpose",
  "perform_subtask_product_guide", "perform_subtask_implement", "publish_artifact",
  "artifact_design_guide", "activate_connector_tools", "get_user_identity",
  // Claude-style names.
  "Bash", "Read", "Write", "Edit", "Glob", "Grep", "LS", "WebFetch", "WebSearch",
];

export function settingsFile() {
  return JSON.stringify({ permissions: { deny: ["*", ...DEFAULT_DISALLOWED_TOOLS] } });
}

export function buildEnv({ dataDir, deviceCode, baseEnv = process.env }) {
  const env = {
    PATH: baseEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: path.join(dataDir, "home"),
    TMPDIR: path.join(dataDir, "tmp"),
    XDG_CONFIG_HOME: path.join(dataDir, "xdg"),
    ABACUSAI_CODING_AGENT_DIR: path.join(dataDir, "agent"),
    ABACUS_AUTO_UPDATE: "off",
    ABACUS_DISABLE_AUTO_MEMORY: "1",
    // Never let a host key or trust flag change which account answers.
    CODELLM_DEVICE_CODE: deviceCode,
  };
  if (baseEnv.ABACUS_BASE_URL) env.ABACUS_BASE_URL = baseEnv.ABACUS_BASE_URL;
  return env;
}

export function buildArgs({ model, settingsPath, disallowedTools = DEFAULT_DISALLOWED_TOOLS, json = true }) {
  const args = ["-p", "--permission-mode", "plan", "--no-agents-md", "--settings", settingsPath];
  if (disallowedTools.length) args.push("--disallowed-tools", disallowedTools.join(","));
  if (json) args.push("--output-format", "json");
  if (model) args.push("--model", model);
  return args;
}

/** stderr's last line is `{"type":"fatal","reason":...}` on exit 1. */
export function fatalReason(stderr) {
  const lines = String(stderr).trim().split("\n").reverse();
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj?.type === "fatal") return { reason: String(obj.reason ?? ""), message: String(obj.message ?? "") };
    } catch {
      /* not JSON */
    }
  }
  return null;
}

export function mapFailure({ reason, message }) {
  const text = message || reason || "unknown error";
  if (reason === "not_authenticated") return new HttpError(401, "Abacus-Login fehlt oder ist abgelaufen.", "not_authenticated");
  if (reason === "access_denied") return new HttpError(403, `Abacus verweigert den Zugriff: ${text}`, "access_denied");
  if (reason === "network_unreachable") return new HttpError(502, "Abacus.AI nicht erreichbar.", "network_unreachable");
  // Checked before the credit pattern: the daily-limit message also says
  // "buy credits to keep going", which is not an exhausted balance.
  if (/usage limit|resets in/i.test(text)) return new HttpError(429, `Abacus-Tageslimit erreicht: ${text}`, "usage_limit_reached");
  if (/credit|quota|billing|insufficient/i.test(text)) return new HttpError(402, `Abacus-Credits erschöpft: ${text}`, "insufficient_quota");
  if (/rate.?limit|too many/i.test(text)) return new HttpError(429, `Abacus-Rate-Limit: ${text}`, "rate_limit_exceeded");
  return new HttpError(502, `Abacus-CLI fehlgeschlagen: ${text}`, reason || "upstream_error");
}

/** The CLI reports some failures only as an `[error] ...` line on stderr while
 *  still exiting 0 with `is_error:false` and an empty result (measured with
 *  CLI 2.10.23: "You've reached today's usage limit for included models"). */
function stderrErrorLine(stderr) {
  const lines = String(stderr).split("\n").map((l) => l.trim());
  const line = lines.reverse().find((l) => l.startsWith("[error]"));
  return line ? line.replace(/^\[error\]\s*/, "") : "";
}

function parseResult(stdout) {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split("\n").reverse()];
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === "object") return obj;
    } catch {
      /* next */
    }
  }
  return null;
}

/**
 * @returns {Promise<{ text: string, usage: object|null, creditsUsed: number|null }>}
 */
export async function runAbacus({
  bin = "abacusai",
  dataDir,
  deviceCode,
  prompt,
  model,
  timeoutMs = 180_000,
  disallowedTools,
  signal,
  spawnImpl = spawn,
}) {
  if (!deviceCode) throw new HttpError(401, "Abacus-Login fehlt.", "not_authenticated");
  const env = buildEnv({ dataDir, deviceCode });
  await Promise.all(
    [env.HOME, env.TMPDIR, env.XDG_CONFIG_HOME, env.ABACUSAI_CODING_AGENT_DIR].map((d) => fsp.mkdir(d, { recursive: true })),
  );
  const settingsPath = path.join(dataDir, "cli-settings.json");
  await fsp.writeFile(settingsPath, settingsFile());
  // An empty, throwaway working directory: whatever the agent might touch is
  // not the proxy's data.
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "abacus-run-"));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawnImpl(bin, buildArgs({ model, settingsPath, disallowedTools }), {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group, so a timeout also ends the CLI's children.
        detached: true,
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn(value);
      };
      const signalGroup = (sig) => {
        try {
          process.kill(-child.pid, sig);
        } catch {
          child.kill(sig);
        }
      };
      const kill = () => {
        signalGroup("SIGTERM");
        setTimeout(() => signalGroup("SIGKILL"), 5000).unref?.();
      };
      const timer = setTimeout(() => {
        kill();
        done(reject, new HttpError(504, "Abacus-CLI hat nicht rechtzeitig geantwortet.", "timeout"));
      }, timeoutMs);
      const onAbort = () => {
        kill();
        done(reject, new HttpError(499, "Anfrage abgebrochen.", "client_closed"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (c) => {
        if (stdout.length < 8_000_000) stdout += c;
      });
      child.stderr.on("data", (c) => {
        if (stderr.length < 64_000) stderr += c;
      });
      child.on("error", (err) => done(reject, new HttpError(502, `Abacus-CLI nicht startbar: ${err.message}`, "spawn_failed")));
      child.on("close", (code) => {
        const result = parseResult(stdout);
        const cliError = stderrErrorLine(stderr);
        // An empty answer together with an [error] line is a failure, not an
        // empty completion: the caller would otherwise read it as "the model
        // returned no extraction" and count it against the auction.
        const emptyWithError = !!result && !result.is_error && !String(result.result ?? "").trim() && !!cliError;
        if (code !== 0 || !result || result.is_error || emptyWithError) {
          const fatal = fatalReason(stderr);
          const message = fatal?.message || (Array.isArray(result?.errors) && result.errors.join("; ")) || String(result?.result ?? "") || cliError || stderr.trim().split("\n").pop();
          return done(reject, mapFailure({ reason: fatal?.reason ?? "", message: message ?? "" }));
        }
        done(resolve, {
          text: String(result.result ?? ""),
          usage: result.token_usage ?? null,
          creditsUsed: typeof result.credits_used === "number" ? result.credits_used : null,
        });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
}

/** `abacusai auth status` prints Name/Email/Org lines; a wrong code prints only the method. */
export async function readAccount({ bin = "abacusai", dataDir, deviceCode, spawnImpl = spawn, timeoutMs = 20_000 }) {
  if (!deviceCode) return null;
  const env = buildEnv({ dataDir, deviceCode });
  await Promise.all([env.HOME, env.TMPDIR, env.XDG_CONFIG_HOME, env.ABACUSAI_CODING_AGENT_DIR].map((d) => fsp.mkdir(d, { recursive: true })));
  return new Promise((resolve) => {
    const child = spawnImpl(bin, ["auth", "status"], { env, cwd: dataDir, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
    child.stdout.on("data", (c) => (out += c));
    child.on("error", () => (clearTimeout(timer), resolve(null)));
    child.on("close", () => {
      clearTimeout(timer);
      const field = (label) => out.match(new RegExp(`^\\s*${label}:\\s*(.+)$`, "mi"))?.[1]?.trim() ?? null;
      const email = field("Email");
      const name = field("Name");
      resolve(email || name ? { name, email, org: field("Org") } : null);
    });
  });
}
