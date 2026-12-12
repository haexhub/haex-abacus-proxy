# haex-abacus-proxy

OpenAI-compatible HTTP proxy that wraps the Abacus.AI CLI (`abacusai -p`) as a
subprocess — the counterpart of [haex-claude-proxy](../haex-claude-proxy). It lets
a project use an Abacus.AI (ChatLLM) **sign-in** instead of an API key.

```text
client (OpenAI API)          this proxy                         upstream
POST /v1/chat/completions ─► spawn `abacusai -p` with       ─►  Abacus.AI
                             CODELLM_DEVICE_CODE=<sign-in>
```

## How the sign-in works

`abacusai auth login` needs a terminal and ends in a machine-bound keystore, so the
proxy runs the same device-code exchange the CLI does (measured in haex-vault,
`specs/096-abacus-delegate/research.md` §3, §12) and stores only the resulting
device code in `$ABACUS_PROXY_DATA/device-code` (0600):

1. `POST /setup/login {"email": "..."}` → `{verificationUri, userCode}`
2. The user opens the URL and confirms the code in the browser.
3. The proxy polls until the code is confirmed and stores the device code.

Both vendor endpoints (`apps.abacus.ai/api/_authenticateDeviceForCodeLlm`,
`/api/_pollDeviceCode`) are private and undocumented; if the vendor changes them,
`/setup/status` reports a specific error. Nothing ever sets `ABACUS_API_KEY`.

## Endpoints

| Route | Notes |
|---|---|
| `POST /v1/chat/completions` | text in, text out. `response_format` `json_schema`/`json_object` is put into the prompt and the reply is cleaned to bare JSON. **No streaming, no images** (image parts are dropped and the prompt says so), `max_tokens` is ignored. |
| `GET /v1/models` | CLI model ids (`ROUTE_LLM`, `ROUTE_LLM_LOW`, …); override with `PROXY_MODELS`. |
| `GET /healthz` | liveness |
| `GET /setup/status`, `POST /setup/login`, `/setup/reset`, `/setup/logout` | only with `PROXY_SETUP_TOKEN`; `Authorization: Bearer <token>` |

## Environment

| Variable | Default | |
|---|---|---|
| `ABACUS_PROXY_DATA` | `./data` (`/data` in the image) | sign-in + the CLI's home/tmp/config, mount a volume |
| `PROXY_SETUP_TOKEN` | – | enables `/setup/*` |
| `PROXY_API_KEY` | – | if set, `/v1/*` requires this bearer |
| `PROXY_MODELS` | built-in list | comma separated CLI model ids |
| `PROXY_CONCURRENCY` | 2 | parallel CLI processes |
| `PROXY_TIMEOUT_MS` | 180000 | per request |
| `ABACUS_BIN` | `abacusai` | |

## Safety / cost notes

- Every request is one agent turn that **spends plan credits** (≈0.16 with a flash
  model up to ≈2–3 with the default `ROUTE_LLM`, per haex-vault's measurements).
  Prefer an explicit cheap model for bulk work.
- **Daily usage limit.** When the account has used up its allowance for the
  included models, the CLI exits 0 with an empty result and prints only
  `[error] You've reached today's usage limit ... resets in about N hours` on
  stderr. The proxy answers that with **HTTP 429** (`usage_limit_reached`) and
  the CLI's message, so a caller can tell an outage from an empty completion.
  The limit covers every included model, an explicit one like DeepSeek too.
- **Security (measured on CLI 2.10.23).** The CLI runs in an empty throwaway
  directory, in `plan` mode, with `deny *` and `--disallowed-tools`. That hard-
  blocks the local tools (bash, file_read/write, grep, glob: "Tool was denied by
  a permission rule"), so the sign-in in `/data` cannot be read. It does **not**
  stop server-side tools: `scrape_url_content`, `web_search_text_only`,
  `get_user_identity`, `perform_subtask_*`, `publish_artifact` and
  `activate_connector_tools` still run, and the last one activates every
  connector of the Abacus account (Gmail, Slack, Drive, Calendar, Jira, Git).
  A prompt-injection in the input text could therefore reach the web and those
  connectors. Mitigation: use an Abacus account/organisation **without
  connectors** for this proxy, and feed it only data you would not mind
  being sent to the web.
- The image pins CLI 2.10.23 (linux-x64 AVX2 and linux-arm64) by SHA-256. Bump version and hashes
  together after checking the vendor's Sigstore bundle.
- Abacus' terms are silent about automated use of the CLI and its sign-in
  endpoints (haex-vault research §7); this is the operator's decision.
