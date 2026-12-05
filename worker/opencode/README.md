# OpenCode editor extension

The image installs the official `sst-dev.opencode` VSIX as a built-in Code
extension. Its commands launch the separately pinned OpenCode CLI from
`worker/Dockerfile`. The extension does not configure a model provider: it opens
an integrated terminal with only `OPENCODE_CALLER=vscode` added and types
`opencode`.

- Upstream source: https://github.com/anomalyco/opencode/tree/v1.0.0/sdks/vscode
- Official Open VSX distribution: https://open-vsx.org/extension/sst-dev/opencode/1.0.0
- VSIX URL: https://open-vsx.org/api/sst-dev/opencode/1.0.0/file/sst-dev.opencode-1.0.0.vsix
- VSIX SHA-256: `ddec815ab9a4a481b351e1ea297996688a443d9ac02cb21b7d9b423ce315e0c4`
- License: MIT, from https://github.com/anomalyco/opencode/blob/v1.0.0/LICENSE

The VSIX is version 1.0.0; the CLI npm package is version 1.19.0. The built-in
extension is outside the ephemeral user extension directory, so fresh and
restored profiles see it without changing saved extension selections.

## EZiL models in OpenCode

Integrated terminals never carry `EZIL_AI_BASE_URL` or `EZIL_AI_PROXY_TOKEN`
(the Machine settings in `worker/scripts/editor-state.sh` null them), so the CLI
cannot authenticate to the computer's EZiL AI proxy itself. Two image parts
connect it without giving the terminal a credential:

- **`ezil-opencode-relay.mjs`** at `/usr/local/lib/ezil/opencode/`. The editor
  launcher's `ezil_editor_prepare` restarts it on every prepare with `--start`.
  `--start` first writes the relay key (below), then starts the detached relay
  and hands it the key and that boot's proxy token over its stdin pipe, which
  it then closes. The relay keeps both in memory only. Neither is in its
  environment (`/proc/<pid>/environ`) or argv. It listens on `127.0.0.1:47631`
  and forwards exactly `GET /v1/models`, `POST /v1/messages` and
  `POST /v1/responses` to `$EZIL_AI_BASE_URL`. It adds
  `Authorization: Bearer <proxy token>` and an `Idempotency-Key`, and drops the
  client's own `Authorization` and `x-api-key`. Every other path, including
  `/v1/chat/completions`, is a local 404. It serves only loopback callers that
  name it as their Host, send no browser marker (`Origin`, `Referer`,
  `Cookie`, `Sec-Fetch-Site`, `Sec-Fetch-Dest`) and present the relay key as
  `Authorization: Bearer` or `x-api-key`. A missing or wrong key gets 401
  `relay_unauthorized` before any route is matched, and nothing is sent.
- **The relay key** at `/run/ezil/opencode/relay-key`: 32 random bytes as 64
  hex characters with no newline, mode 0600, in a 0700 directory. It is not
  the proxy token and is never forwarded. A valid key already there (a regular
  0600 file of this user) is kept for the rest of the runtime, so an OpenCode
  started earlier, which read it once at its start, keeps working when the
  editor relaunches. Anything else is replaced with a new key.
- **OpenCode's managed config scope** at `/etc/opencode`, which OpenCode 1.19.0
  merges last on Linux (`packages/opencode/src/config/config.ts`, managed dir):
  - `opencode.json` declares the `ezil` provider: name `EZiL`, the relay's
    `baseURL`, the placeholder `apiKey` `ezil-relay-not-ready`, and
    `@ai-sdk/anthropic` as the fallback package. Without that fallback a model
    would default to the openai-compatible package, which uses
    `/chat/completions`. The placeholder is not a secret and the relay refuses
    it. Both pinned SDKs refuse to start without an apiKey, and the placeholder
    keeps a person's own `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` out of these
    requests. The image build and tests allow no `{file:}` and no `{env:}` in
    this file.
  - `opencode.jsonc` links to `/run/ezil/opencode/catalog.jsonc`, which the
    relay writes after each verified catalog read. OpenCode reads it after
    `opencode.json`. Besides the models, it sets the provider's `apiKey` to
    `{file:/run/ezil/opencode/relay-key}`, the only file reference OpenCode is
    given.

### The catalog

The relay reads `/models` through the proxy when it starts. Until the first read
succeeds it retries every 3 s for two minutes, then every 30 s. After a success
it re-reads every 10 minutes, and soon after any catalog refusal
(`os_model_not_included`, `model_not_found` and the like). A failed read keeps
the last verified list. The relay writes no catalog while it has no proxy
credential, and removes any it finds, so OpenCode shows no EZiL models rather
than ones that cannot answer.

The rules for which rows are listed are ported from the EZiL Models extension
(`extensions/ezil-models/src/gateway.ts`). A row is listed when all of these
hold:

- the catalog uses the `ezil.gateway.models.v1` contract;
- the row is enabled and `available` for this caller (or unavailable only
  because of an active global pause);
- its first protocol is `anthropic-messages` (package `@ai-sdk/anthropic`,
  `POST /v1/messages`) or `openai-responses` (package `@ai-sdk/openai`, whose
  1.19.0 `languageModel` is `POST /v1/responses`);
- it says `streaming: true`, because the CLI always streams;
- the owner's plan includes it (`x-ezil-os-included-models`).

The Gateway's `default_model` becomes OpenCode's `model`, or else the first
listed tool-calling row. This replaces the CLI's free upstream default, which
the TUI otherwise takes from the first provider it loaded. The relay skips this
when the person's own global config (`~/.config/opencode/`) names a `model`.

Upstream providers, a person's own `opencode auth` logins and their own config
are left as they are. The managed scope adds the EZiL group; it does not
disable anything.

### Retries and billing

The Gateway requires an `Idempotency-Key` on Responses, and answers a repeated
key with the same bytes with 409 `idempotency_replay`: nothing is sent and
nothing is charged (Gateway `docs/OS-INTEGRATION-CONTRACT.md` §6). OpenCode
sends no key, and it retries a failed turn (up to 5 times on 5xx, 429 and
transport errors) with the same bytes. The relay therefore keeps one key per
turn:

- The same route and bytes reuse the key of an attempt that has not finished,
  provided they are sent again within 5 minutes of its last send. "Not finished"
  covers an attempt that is in flight, was refused or failed, or was cut off
  before its terminal event (`message_stop`, `response.completed` or
  `response.incomplete`). Terminal events are read as SSE frames: the frame's
  `event:` field, or else its data's top-level JSON `type`, once the frame's
  blank line arrives. Model text that contains those words never ends a turn.
- A 409 `idempotency_replay` does not end the turn either. A retry of the same
  bytes is answered "already processed" again, never with a new key, so it is
  never charged twice. A new message starts a new turn.
- An automatic retry after the Gateway admitted a request is answered "already
  processed" instead of being charged twice.
- A refusal before admission leaves the key unused, so a retry after it runs
  normally.
- A finished reply ends the turn. The same first prompt in a new session, which
  OpenCode sends as identical bytes, then gets a new key.

Refusals reach the CLI as `{"type":"error","error":{"type","code","message"}}`,
which both pinned SDKs display. Gateway and proxy codes, request ids and the
proxy's own messages are kept.

### Limits

- **Restart OpenCode to see a changed catalog.** OpenCode reads its config once
  per start. On AWS the computer's credential arrives after the desktop opens,
  so an OpenCode started in the first seconds shows no EZiL models until it is
  restarted.
- **Same-user code can reach the relay.** The desktop runs as root, so any
  process in it can read the relay key or the relay's memory. Like the proxy
  token itself, the key is not an isolation boundary against code running in
  this computer. It stops callers that can reach loopback but cannot read the
  file: a web page in the desktop browser, and loopback forwarders such as
  code-server's `/proxy/47631`. The Worker also refuses `/proxy` and
  `/absproxy` to 47631, and 47631 port hosts.
- **Without the relay key, OpenCode starts without EZiL models.** OpenCode
  1.19.0 refuses to start on a config whose `{file:}` is missing. Only the
  relay's catalog references the key file, and a catalog exists only after
  `--start` has written the key. If the relay never started, or `--start`
  could not write the key (it then also removes any earlier catalog), OpenCode
  opens as usual. A person's own config, logins and history are kept, and
  OpenCode's own providers are offered. No EZiL model is listed and nothing
  is sent to the relay. If the key file is deleted while a catalog exists,
  OpenCode does not start until the editor's next prepare writes a new key.
- **Images are not sent.** Models are listed for text input only.
- **No thinking block binding.** For Claude 5.1 and later, OpenCode 1.19.0 asks
  for adaptive thinking with `thinking.block_binding` (and its
  `thinking-binding-controls` beta). The Gateway's Messages validator refuses
  that field. Each such Messages row in the catalog carries OpenCode's own
  opt-out, `options.thinking: {type: "adaptive", blockBinding: false}`, so the
  CLI sends `thinking: {type: "adaptive"}` and nothing else changes. The relay
  never edits a request body.
- **The managed default wins at each start.** OpenCode's TUI checks the
  configured `model` before the person's recent picks, so every new OpenCode
  start opens on the EZiL default, even after another model was picked in an
  earlier session. Switching within a session works as usual. A `model` in a
  project's `opencode.json` is also replaced. One in the person's global
  config (`~/.config/opencode/`) is respected, and the managed default is then
  left out.
- **Input limits are byte bounds.** The Gateway's `max_input_tokens` bounds a
  body's UTF-8 JSON bytes plus a 1,056-byte framing allowance on Messages (as
  the EZiL Models extension reads it), and the proxy caps Responses bodies at
  256 KiB. Each row's OpenCode input limit is the smaller bound at five bytes
  per token, so OpenCode compacts before reaching it. A body over the cap gets a 413, which OpenCode
  reads as a context overflow. A single message larger than the cap cannot fit:
  OpenCode stops with "Request body is too large for EZiL AI." and nothing is
  sent.
