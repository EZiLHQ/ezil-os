# Managed Codex panel ("Codex with EZiL") — contract

Report 6c81fb63. The Claude panel's design (docs/MANAGED-CLAUDE-PANEL-PLAN.md) carries over: an owner intent the guest can't
mint, a host-only forwarder that holds the only credential, the CLI on the host in the isolated runtime, and the
user's own install and sign-in left unchanged when the managed route is OFF. This file pins every value the host
(`infra/host-agent`), the Worker, the app and the shell share. Test vectors are in §6, and both sides test against them.

## 1. What the pinned extension does (measured 2026-12-07)

- Extension: `openai.chatgpt` 26.51123.101703, linux-x64, VSIX sha256
  `5b233f5c7992439a352c9292c406d6ffb15572226dfc16771dc3ba636d3e61d5`
  (`infra/host-agent/lib/ezil_host/vendor_codex_manifest.json`).
- Bundled CLI: `bin/linux-x86_64/codex`, `codex-package.json` version `0.173.0-alpha.4.1`, sha256
  `d4ecbfd77bf580de8e10c5c6f1044939e85f239338cb47b865bfae282d664dcc`.
- The extension starts Codex in exactly one place (`startCodexProcess`), with exactly this argv:
  `-c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled`.
- Executable: `chatgpt.cliExecutable` if set, otherwise `<extension>/bin/linux-x86_64/codex`. That setting is application-scoped
  and documented as "DEVELOPMENT ONLY". Setting it would change the user's personal install for every window, so it is
  NOT used.
- Environment: the extension host's `process.env`, plus the `http.proxy` settings, plus `PATH` with the bin dir appended,
  plus `RUST_LOG=warn` and `CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_vscode`. `CODEX_HOME` comes only from the extension
  host's own environment, or from a login-shell probe in remote windows. There is no per-launch override.
- So no supported per-launch override exists. The managed route uses the host-verified copy that vendor_codex already
  binds read-only over `<extension>/bin/linux-x86_64` (the user's profile bytes are never changed). In that copy, `codex`
  is the EZiL wrapper (§3), and the vendor binary sits next to it under another name.
- `codex app-server proxy`/`daemon` are not used. They expose the app-server on a control socket with no per-connection
  peer check and no owner-intent check, which panel_channel's per-launch checks provide.
- Measured, offline, under the managed CODEX_HOME:
  - The app-server ran two turns: 2 Responses requests (tool loop), then 1. No auxiliary call and no server request.
    `maxInFlight=1` is enough.
  - Bodies were 78,316 / 78,734 / 79,130 bytes. The wire shape is identical to stock codex-cli 0.173.0.
  - Without `model_catalog_json`, `model/list` offers 11 OpenAI models. With a one-entry catalog it offers exactly
    `gpt-6.1-sol`.
  - The catalog entry is the binary's own embedded entry, extracted verbatim from the verified binary at launch
    (never committed or redistributed). Its digest is pinned in §6.
- The managed `config.toml` must also set `[analytics] enabled = false`, because `--analytics-default-enabled` turns it on.

## 2. Owner intent `ci1`

```
intent = {v: 1, operationId, ownerUserId, computerId, generation, leaseEpoch, bootId,
          models: [alias, ...], maxLaunches, notBefore, notAfter}
mac    = hex HMAC-SHA256(control key raw bytes, "ci1|" + canonical JSON of intent)
```

- **Canonical JSON:** exactly pi1's (`panel_intent.canonical`, `worker/src/panel-intent.ts canonicalJson`).
- **Ids:** `operationId`, `ownerUserId` and `computerId` follow the Worker UUID rule; `bootId` follows the host BOOT_RE.
- **Integers:** non-negative safe integers. `1 <= maxLaunches <= 64`, and `notBefore < notAfter <= notBefore + 3,600,000`.
- **`models`:** a LIST of 1..4 unique Gateway aliases (`^[a-z0-9][a-z0-9._-]{0,63}$`). None may start with `claude-`. Each
  must be on the Worker's `CODEX_PANEL_MODELS` allow-list (comma separated; staging: `gpt-6.1-sol`). An empty or invalid
  list turns the route off.
- **Never interchangeable with pi1:** another domain (`ci1|`), another `models` shape, another route, store, socket and
  config key. A pi1 intent never opens Codex, and a ci1 intent never opens Claude.
- **Worker issue:** `POST /sandbox/:name/codex-intent`, authenticated exactly as `/panel-intent` (PreviewV2 over the exact
  request, owner = the token's user, binding = the live tunnel record, boot read from the host).
  - The body is exactly `{"operationId": <uuid>, "models": [...]}`.
  - Defaults: 8 launches and a 1,800,000 ms window.
  - Codes, as panel-intent: `codex_intent_disabled` 404, `model_not_offered` 403, 409, 401.
- **Delivery:** `POST /__ezil/control/codex-intent/<sha256(body)>` with gw1, body exactly `{"v": 1, "intent": {...}, "mac": "<hex>"}`.
  - The host verifies it with the checks every launch repeats and stores `runDir/codex-intent/intent.json` (0600 in a 0700
    dir). One intent per operation. A newer operation replaces the current one, and a re-signed operation is refused.
  - The host's ack has the same shape as panel-intent's.

## 3. Guest and host launch

- **Host opt-in:** `cfg["codexPanel"]`, with the same pattern as `claudePanel`. Keys: `forwarderPort` (default 8788, never
  `claudePanel.forwarderPort`), `maxInFlight` (1), `intervalSeconds` (5), `memoryMiB`, `pidsLimit`. No key means OFF.
- **Guest socket:** `/run/ezil/codex-panel/panel.sock` (a read-only bind, per computer and boot, like Claude's).
- **Wrapper** (the `codex` the extension starts, inside the verified copy). Its bytes, and the relay's, are pinned by digest
  in host code and published atomically with the verified tree. In both modes it first unsets the EZiL boot credentials
  (`EZIL_AI_PROXY_TOKEN EZIL_AI_BASE_URL EZIL_EDITOR_BRIDGE_TOKEN EZIL_PROFILE_EDITOR_BOOT_TOKEN`).
  - Socket present (ON): it runs `exec <code-server node> <relay> <socket> "$@"`. The relay is panel-relay.mjs's framing
    with Codex messages, sends `{argv, cwd}` only, and never sends environment.
  - No socket (OFF): it execs the vendor binary with the same argv and environment, so stdio and the exit code pass
    through. The user's own `~/.codex` sign-in is unchanged.
- **Host launch:** accepts exactly the §1 argv, and refuses anything else with ERROR `refused`. It runs the verified
  binary in the isolated runtime with:
  - the managed CODEX_HOME (codex_home.render, with the catalog and analytics off) bound where Codex sees it;
  - the verified bin tree on PATH;
  - the workspace;
  - env exactly `{CODEX_HOME, EZIL_CODEX_LAUNCH_KEY, HOME, PATH, RUST_LOG=warn, CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_vscode}`.
  - The forwarder on `127.0.0.1:<forwarderPort>` is its only network path. Each launch consumes one `ci1` launch.
- **Netns:** if Codex shares the Claude panel's netns, a guest `thread/start` that overrides `config`/`modelProvider` to
  another loopback port must reach nothing usable. Either a separate netns, or a test proving that.

## 4. Grant renewal (host → app; server-held credentials)

- `POST <app origin>/api/compute/aws/codex-grant`, with the headers of the storage sampler (`storage.py`,
  `billing/http/host-storage.ts`): `X-Ezil-Computer-Id`, `X-Ezil-Generation`, `X-Ezil-Lease-Epoch`, `X-Ezil-Timestamp`, and
  `X-Ezil-Signature: v1=<hex HMAC-SHA256(control key, "ezil-codex-grant-v1|ts|computerId|generation|leaseEpoch|sha256hex(body))>`.
- Body: the stored delivery body, verbatim (`{"intent", "mac", "v"}`).
- The app verifies, in order:
  1. the header MAC, with the same control-key lookup and freshness as host-storage;
  2. the ci1 MAC, under the same key;
  3. that the intent's binding equals the header epoch;
  4. that `notBefore <= now < notAfter`;
  5. that the computer is still owned by `intent.ownerUserId`.
- It then mints the owner's short-lived access token server-side with the existing machinery
  (`universe-profile/ai-credential.ts` mint and cache, renewed at half-life, never per grant). It exchanges it at the
  Gateway's `POST /v1/token/exchange` with the server-held `ezs_` credential and policy id (env; never on the host or in
  the guest).
- 200: `{"grant": "ezg_…", "expiresAt": <ms, <= min(Gateway expires_at, intent.notAfter)>}`.
- Refusals: JSON `{"error": code}`.

  | Status | Codes |
  |---|---|
  | 401 | bad or stale signature |
  | 403 | `codex_intent_invalid`, `not_owner` |
  | 409 | `computer_changed` |
  | 404 | `codex_grant_disabled` (credential or policy unset) |
  | 503 | `owner_token_unavailable`, `gateway_unavailable` |
  | 502 | `gateway_refused` (plus an allow-listed Gateway `code`) |

- Nothing logs a token, credential, grant or MAC.
- Gateway grants live at most 5 minutes (delegation_issue). The host re-requests with less than 60 s left (codex_grant).
- For report 6c81fb63 the credential and policy are SQL 91's `os-codex-qa` (one enrolled subject). Any other owner gets
  `gateway_refused`/`delegation_forbidden`, which the forwarder shows as its inline EZiL line.

## 5. Gating dependencies

- The host agent and the guest wrapper ship only in the Mumbai host AMI. A staged editor reply therefore needs an AMI
  bake and promotion (release lead or founder).
- The Worker, app and shell changes deploy through the normal OS staging release.
- Gateway: b706e00 + flags (stage branch), SQL 91, and SQL 92 (Sol-only bound) or 87.

## 6. Test vectors (generated once; both languages test against these)

```
control key (hex)   000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f
intent              {"v":1,"operationId":"6c81fb63-0000-4000-8000-000000000001","ownerUserId":"6c81fb63-0000-4000-8000-0000000000aa",
                     "computerId":"6c81fb63-0000-4000-8000-0000000000cc","generation":3,"leaseEpoch":7,
                     "bootId":"0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d","models":["gpt-6.1-sol"],"maxLaunches":8,
                     "notBefore":1796650000000,"notAfter":1796651800000}
canonical           {"bootId":"0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d","computerId":"6c81fb63-0000-4000-8000-0000000000cc","generation":3,"leaseEpoch":7,"maxLaunches":8,"models":["gpt-6.1-sol"],"notAfter":1796651800000,"notBefore":1796650000000,"operationId":"6c81fb63-0000-4000-8000-000000000001","ownerUserId":"6c81fb63-0000-4000-8000-0000000000aa","v":1}
ci1 mac             a24e51c6d717f55b8991e97b02cebef13192f76566a748ad15793c47952f9016
pi1 mac (same JSON) 1e8dd98c4f8bc387b0c34f5c55e496ab1f3193f5a645fc68a222b7b009ba8cb6   (must NOT verify as ci1)
grant body          {"intent":<canonical intent>,"mac":"a24e51c6…9016","v":1}   (json sort_keys, no spaces)
grant body sha256   23395092d18d1c8727a633dd2fcf99fd58c208448991da593328f0422725c0f1
grant ts            1796650100
grant mac input     ezil-codex-grant-v1|1796650100|6c81fb63-0000-4000-8000-0000000000cc|3|7|23395092d18d1c8727a633dd2fcf99fd58c208448991da593328f0422725c0f1
X-Ezil-Signature    v1=cd9ab9354a94d10dc5c53486b8b04caa23f481c1709ac36e1a70a759b524fef2
catalog entry       sha256 of json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False) of the binary's
                    embedded gpt-6.1-sol entry: 9facdcab82e33a3edd76b6fbc7b990562f4f466bd310d6a32b5457a8bfe9bc34
```

## 7. Host implementation notes (infra/host-agent, branch feat/os-codex-panel-host-r2-20261207)

These are where the host differs from, or adds to, §1–§4:

- **`codexPanel` keys.** Two keys are added to §3's five:
  - `gatewayOrigin` is the Gateway origin the forwarder sends to, and ON requires it. The staging AMI bakes
    `https://ai-staging.ezil.work`.
  - `grantFixtureDir` is staging only. When set, it uses the SQL 91 fixture exchange instead of the app renewal.

  `forwarderPort` may be neither 8787 nor the configured `claudePanel.forwarderPort`.
- **Catalog.** The pinned binary embeds the object pretty-printed (`{\n  "models": [`), so the object start is
  matched as `\{\s*"models"\s*:`. Brace matching and the §6 digest check are as specified. Only `gpt-6.1-sol`
  has a pinned entry, so ON also requires the intent's `models` to be exactly `["gpt-6.1-sol"]`. Otherwise
  the route is OFF.
- **Netns.** Codex has its own netns (`ezil-codex-panel`), so §3's negative test is not needed. Codex also has
  its own runc container prefix (`ezil-codex-`), bundle dir and cgroup tag, so neither panel's reaper or
  teardown touches the other's launches.
- **Codes.** ci1 refusals are `codex_intent_*`, and the gate's no-intent code is `codex_not_authorized`. Edge
  refusals are as for panel-intent: a body that is not `{v, intent, mac}` is a 409 `codex_intent_body_invalid`.
- **Store.** The store also keeps the delivered body verbatim, which is the §4 grant body.
- **Runtime paths.** The verified tree is at `/run/ezil-codex/bin`. `HOME` = `CODEX_HOME` =
  `/run/ezil-codex/home`. `PATH` is `/run/ezil-codex/bin:/usr/local/bin:/usr/bin:/bin`. The bundled `bwrap`
  is not on PATH, so Codex warns and uses the bundled one, as a stock launch does.
- **Grant renewal.** A transport error, 429, 500, 503 or 504 is retried within 4 s, then the host waits 5 s.
  The expiry is also capped at `intent.notAfter`.
- **Wrapper scope.** The wrapper is published in every verified tree, not only on `codexPanel` hosts. Off the
  managed route it is a passthrough to `codex.vendor`.
