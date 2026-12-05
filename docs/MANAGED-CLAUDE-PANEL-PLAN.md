# Managed Claude Code panel on AWS desktops: implementation plan

Plan only. Nothing is built, applied, deployed or enabled. This is a read-only analysis of:

- `c3a46bb` (wrapper + vendor CLI);
- `c4ed45f21` (impl/native-release);
- `04c33d160` (impl/native-host-channel);
- `b47f1bd17` (bare policy).

Citations use the form `sha:path:line`.

## 0. Decision: Option B

The CLI runs in the host's native isolated runtime. The guest wrapper becomes a thin stdio relay over
a host-local, per-boot unix socket. Owner-attested create, renew and stop go OS → Worker → edge, as
the native create does today. Panel IO never crosses the Worker.

**The limit both options share.** With a UID-0 guest and no guest-readable secret, the host can
identify **the container, not a process in it**. It has two ways to do that:

- the veth source address, anti-spoofed at `c3a46bb:infra/host-agent/lib/ezil_host/desktop.py:422,427`;
- a host unix socket bind-mounted into the guest, checked with `SO_PEERCRED`. The peer's pid namespace
  is compared to `container_scope(cfg)` (`desktop.py:860-879`). The socket is bound through the same
  path `vendor_cli.provision` uses (`desktop.py:655-659`).

Neither way distinguishes the extension's CLI from Claude's Bash tool, repo code or another
extension. All of them are UID 0 in one pid namespace and can ptrace the CLI or run it with `-p`.
**No design here authenticates "the panel".** Whoever reaches the channel drives it. Spend is bounded
only on the host, by model pin, budget, rate, concurrency and TTL.

**Option A (CLI in the guest, host relay injects the grant).** Possible, but only weakly.

- It needs either a new host INPUT rule (today only `10.200.0.1:53`, `desktop.py:427-429`) or the
  socket plus an in-guest TCP→unix shim.
- It gives every guest process a raw Messages oracle billed to the owner: any system prompt, any tools.
- Engine binding is unenforceable.
- The guest decides how each call is classified.
- The owner's Node/ABI pins and "raw ordered IO" have no meaning in A, because the host runs nothing.
- It is no worse than today's `/ai/v1`, where the guest already holds an HMAC proxy token
  (`c3a46bb:worker/src/ai-proxy.ts:143-176`). It fails the binding requirements.
- **A is a fallback only, and only with owner sign-off.**

**What B adds.**
- The grant, the grant-injecting relay and the model connection are physically out of the guest's reach.
- The host execs a pinned binary with argv and env the host builds itself.
- The guest controls only the prompts and the permission answers.

**What B costs** (owner sign-off, §9):
- Tools run on the native rootfs (`04c33d160:infra/host-agent/lib/ezil_host/native_isolation.py:360-410`).
- The tool set is policy-limited (bare policy: `Bash, Edit, Read`, b47f1bd17 doc).
- There is no IDE MCP across the netns, so diffs and selection degrade.
- History and resume live on the host.

**Option C is rejected.** C runs the CLI on the host with guest-served MCP tools. It needs a new tool
policy and breaks the Edit/diff UX.

**Why the existing turn API is not the panel channel.** `native_driver.mjs:155` already serves
`runtime_rpc`, and the app contract exists (`c4ed45f21:app/src/server/native-session/runtime-contract.ts:414-422`).
It does not fit a panel:

- one RPC can be in flight (`runtime_busy`, `04c33d160:native_session.py:426`);
- each call is capped at 10 s (`:430`, `edge.py:404`);
- frames are capped at 131072 bytes (`native_driver.mjs:35`);
- reads are cursor-polled;
- Core's CLI wire owns CLI fds 4-6.

The task ACK (`native_session.py:520-526`) is therefore never evidence of panel support.

## 1. Components and files

Base: compose both native branches onto `c3a46bb` (§11).

### App (OS)

- **`accepted-policy.ts`**: keep `NATIVE_ACCEPTED_PROFILE` byte-identical (`c4ed45f21:...:12-14`).
  - Add a frozen `NATIVE_PANEL_PROFILE` with profileId `ezil-native-claude-panel-v1`, revision
    `panel-cli2.1.334-r1` and cliVersion `2.1.334`.
  - Pin `model` (captured: `claude-opus-5-5`) and `smallModel`. Pin the tools and permission mode.
  - Set `maxOutputTokens ≥ 128000`. Today it is 64000 (`native_session.py:62`), and the CLI sends 128000.
  - Add `loadAcceptedPanelDeployment`, cloned from `loadAcceptedNativeDeployment` (`:63-84`).
  - Generalise `validArtifact`, which hard-pins `2.1.310` at `:35`.
  - Pin the panel `gatewayOrigin`. `:78` allows only `ai-staging.ezil.work`.
- **`production.ts`**: add `createProductionPanelHostTransport`, mirroring
  `createProductionNativeHostTransport` (`c4ed45f21:.../production.ts:15-19`).
- **`aws-host-transport.ts`**: widen `profileId`.
  - Allow `renew` and a new `stop` for the panel only. Task `supportsKind('renew')` stays false.
  - `nativeDeliveryBody` carries `task: null` plus a sealed `panel: {model, smallModel, policyRevision, wallSeconds}`.
- **`http.ts` / `broker.ts`**: add `POST /api/shell/native-panel-sessions` with `/{id}/renew` and
  `/{id}/stop`. They reuse the cookie → `currentAccessToken` → `authority.ts` claim → c9 exchange
  pipeline (`04c33d160:docs/NATIVE-SESSION-BROKER.md`, write pipeline 1-6).
- **`shell/ezil/apps/code.js`**: while Code is open and the owner has opted in, create the session and
  renew every ≤180 s. Readiness comes only from the panel status `attachable`.

### Worker

- **`04c33d160:worker/src/aws-native-session.ts`**: add a closed panel variant to `DELIVERY_KEYS`
  (`:26`) and `bindsToClaims` (`:87`):
  - `panel` replaces `task`;
  - kinds are `create|renew|stop`;
  - readiness (`:168`) accepts the panel profileId.
- `call()` (`:105-116`) is unchanged: gw1 `signGatewayHeader` over the control key.

### Host agent

- **`native_session.py`**: add `PANEL_PROFILE_ID`, `PANEL_PROFILE` and `PANEL_POLICY_DIGEST` beside `:54-65`.
  - Test that `POLICY_DIGEST` is still `sha256:669f2e04…5e3e` (b47f1bd17).
  - `valid_delivery` (`:137-140`) accepts exactly the two profiles.
  - In `admit` (`:313-368`), task renew stays `renew_unsupported` (`:321-322`).
  - Panel renew rotates the grant: same op, session and placement, a new `grantId` checked at `:339`,
    then `write_credential` and fd3 `grant_rotated`.
  - Panel stop calls `_fence`.
  - `_run` (`:457-477`) calls `start_panel_relay`. The state becomes `attachable` when the relay reports `listening`.
  - Reuse `_authorize` (`:445-454`), the watchdog (`:494-498`), `_local_cap` (`:441-443`),
    `_fence`/`_cleanup`/`fence_all` (`:611-644`) and `holds_idle` (`:651-664`).
- **`native_isolation.py`**:
  - `start_panel_relay` reuses `Cgroup.create` (`:140`) with leaves `relay`, `cli-1` and `cli-2`,
    plus `write_credential` (`:263`), and `spawn_driver` (`:529`) with fd3 only.
  - It calls `apply_network` (`:340`) with a panel `nft_ruleset` variant (`:318`):
    - `lo` is accepted;
    - `meta skuid <nativeServiceUid>` may reach the resolver on :53 and tcp :443;
    - every other uid is dropped, so the CLI has no internet.
  - `spawn_panel_cli` is a multi-spawn variant of `spawn_cli` (`:662-701`, which refuses a second
    spawn at `:666`). It takes only host-built argv and env and binds the workspace at `/workspace`
    (the guest path, `c3a46bb:desktop.py:649`).
  - The root **retains both pipe ends** (compare `:615-623`).
  - `capture_identity` (`:703-711`) compares a path string. For the panel, compare `st_dev`/`st_ino`
    of `/proc/<pid>/cwd`'s workspace ancestor with the host `<dataMount>/workspace`, instead of
    comparing strings. This needs a kernel witness.
  - `stop` (`:720-760`) is unchanged: relay first, then cgroup, netns and credential.
- **New `native_panel_bridge.py`**:
  - creates `<runDir>/panel/<computerId>/g<gen>/panel.sock` (directory 0711, socket 0666);
  - runs the peer checks, the argv allowlist, the framing and backpressure (§2).
- **New `native_panel_relay.mjs`** (service UID, in the runtime netns): serves only `POST /v1/messages`
  on `127.0.0.1`, behind a local capability.
  - Pins `model`/`smallModel`.
  - Uses the `anthropic-beta` allowlist (parity with `ai-proxy.ts:71-77`).
  - Caps `max_tokens`, request bodies at 4 MiB and concurrency at 2.
  - Injects `Bearer ezg_…` from the 0600 file.
  - Pins TLS by CA and SPKI (compare `native_isolation.py:646-647`).
  - Streams SSE unbuffered, parsing usage like `ai-proxy.ts:449-500`.
  - Sends fd3 receipts.
  - It **publicly duplicates Core's grant injection**, so it needs owner sign-off. The alternative is
    a Core relay-only export, which is unverified.
- **`desktop.py`**: in `build_spec`, add the extra bind of the panel directory to
  `/run/ezil/claude-panel` (`ro,nosuid,nodev,noexec`). Record `container_scope` at start.
- **`agent.py`**: route through the existing `native-session` op (`04c33d160:agent.py:227-272`).
  Desktop stop already fences through `_native_fence` (`:599,618-622`).
- **`native_artifact.py`**: add `nativePanelRuntimePin`. `CLI_VERSION`/`validate_pin` pin 2.1.310
  (`c4ed45f21:native_artifact.py:30,46`); make them per-profile without loosening the 2.1.310 pin.
  - The panel manifest includes `runtime/node` (`04c33d160:native_artifact.py:224,271-276`) and the
    relay digest.
  - It also includes the CLI at sha256 `38f89b5a…7b05` (`c3a46bb:vendor_cli.py:36`), retrieved from
    the vendor and checked by `install`. It is never taken from the guest profile.

### Image (`worker/`, an image input)

- **`claude-process-wrapper.sh`**: keep the version gate (`:22-40`). On a match, run
  `exec node /usr/local/lib/ezil/claude-panel-relay.mjs "$@"`.
- **New `claude-panel-relay.mjs`**: forwards no env, pumps frames, exits with the CLI's code.
  On a refusal it prints a fixed message and exits 126.
- **`Dockerfile:332-336`**: COPY the relay. The runtime `node` exists (`editor-state.sh:65`).

## 2. Wire protocol (guest ⇄ host socket)

**Framing.** Each frame is `u32be len | u8 type | u64be seq | payload`, payload ≤ 65536 bytes.

| Direction | Types |
|---|---|
| guest → host | `01 HELLO` (JSON ≤ 8 KiB, seq 0), `02 STDIN`, `03 STDIN_EOF`, `04 SIGNAL{SIGINT\|SIGTERM}` |
| host → guest | `81 READY{attachId, runtimeId, model, smallModel, policyRevision}`, `82 STDOUT`, `83 STDERR`, `84 EXIT{code, signal}`, `8F REFUSED{code}` |

**Auth.** There is no bearer token on this hop. All of these must hold:

- the `SO_PEERCRED` pid namespace equals the recorded `container_scope`;
- `boot_id()` equals the record's `bootId` (`native_isolation.py:63`, `native_session.py:345-354`);
- the placement equals the live lease;
- the panel record is `attachable` and `now < min(authorized_until, _local_cap)`.

This proves "this computer's guest" and nothing narrower.

**Ordering.** Sequence numbers rise by exactly 1 in each direction over one `SOCK_STREAM`. Bytes are
never parsed or reordered. stdout and stderr each keep their own order.

Any of these closes the socket and `cgroup.kill`s that attach's CLI:

- a gap, a duplicate or a seq regression;
- an unknown type;
- an oversize frame;
- a second HELLO;
- STDIN before READY.

**HELLO.**
- Body: `{v:"ezil-claude-panel/1", extensionVersion:"2.1.334", argv, cwd}`.
- `cwd` must realpath under `/workspace`.
- `argv` is matched against an allowlist pinned in the descriptor and captured from the real extension.
- The host builds the argv itself. It allows `--model` only as the sealed model, `--permission-mode`
  only with policy values, and `--resume` only with a uuid from host panel state.
- Anything else, including `--dangerously-skip-permissions`, `--mcp-config`, `--settings` and
  `--add-dir`, gets `REFUSED argv_not_allowed`.
- Guest env is never forwarded.
- Host env: `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN=<local cap>`, the model variables, the
  max-output variable, and no-autoupdate / no-nonessential-traffic. `HOME` and the config dir point at
  the state leaves. The names are unverified (§10).

**Replay.** The socket carries no token. A reconnect is a new attach and a new CLI; streams are never
resumed. On the control plane:
- the PreviewV2 signature covers the exact body bytes;
- the edge path carries `sha256(body)` (`04c33d160:edge.py:93`);
- operationId idempotency rejects a different input as `operation_conflict` (`native_session.py:323-329`).

**Limits.**
- 2 concurrent attaches and 10 attaches per minute.
- 1 MiB buffered per direction. Socket reads stop while CLI stdin is full; stdout reads stop while the
  socket is unwritable.
- 256 MiB of stdin per attach.
- `maxTurnMs` and `wallSeconds` from the panel profile.

## 3. Credential lifecycle

- **Mint.** The OS runs the c9 exchange (`ezs_` + the owner's Supabase proof → `ezg_`). The result is
  a fixed 5-minute grant (BROKER.md steps 4-5) that travels only in the sealed body.
- **Store.**
  - The grant lives at `<nativeGrantRoot>/<key16>/credential`: 0600, service UID, tmpfs
    (`native_isolation.py:12-14,263-290`). It is never mounted into the desktop or the CLI.
  - The relay re-reads it whenever it receives `grant_rotated`.
  - A 256-bit local capability goes to the relay over fd3 and to the CLI in its env. It is usable only
    on the netns loopback. The native Bash tool can read it, which is accepted: it can only make
    policy-limited, owner-billed calls.
  - The guest gets nothing.
- **Renewal.**
  - `GRANT_MAX_MS` is 330 s (`native_session.py:82`). The OS renews every ≤180 s, but only while the
    owner's tab sends cookie heartbeats.
  - No renewal path exists today (`:321-322`; transport `supportsKind`). This is a top blocker. The
    panel stops within about 5.5 min of the owner leaving.
- **Revocation.**
  - Stop, export or fence: `fence_all` runs before the volume goes (`agent.py:599-622`).
  - Owner or placement change: the watchdog checks every 20 s (`native_session.py:83,494-498`).
  - Missed renewal: the local cap (`:485-487`).
  - Panel stop: `_fence`.
  - Worst case: the relay stops within 20 s. The grant can live up to 5.5 min, but only on the host.
  - Gateway-side revocation is unverified.

## 4. Billing and settlement

- Each `/v1/messages` is one Gateway request, settled against the grant's
  `sourceAuthorization.budgetMicro`.
- The relay classifies each request:
  - **foreground** when `model` is the sealed model;
  - **small** when `model` is the sealed `smallModel`. This class covers title calls and any other
    small-model calls.
  - Anything else gets a local 400 `model_not_offered` with no upstream call.
- Whether small-model requests may carry `tools` is decided by qualification, not fixed here.
- The capture must confirm that a title call is among the small requests before the smoke can claim a
  title settlement.
- The relay adds `x-ezil-call-class` (Gateway support is unverified) and sends an fd3 receipt:
  `{attachId, n, class, model, gatewayRequestId, status, usage, startedAt, endedAt}`. Receipts never
  include bodies or tokens.
- The root journals the receipts. Status exposes only counts per class, because answers are capped at
  4096 bytes (`aws-native-session.ts:23`).
- Cancelled streams abort upstream. How the Gateway settles a partial stream is unverified.

## 5. Failure modes (all fail closed)

| Condition | Result |
|---|---|
| Gate off, or pin or witness missing | `native_unavailable` (`native_session.py:94-104`), exit 126 |
| No socket, or no attachable record | `panel_not_authorized`, exit 126. There is no fallback to sign-in or to the guest CLI. |
| Peer, boot or placement mismatch | Refused, no spawn |
| argv off the allowlist, or extension ≠ 2.1.334 | Refused (wrapper gate `:22-40`) |
| Framing violation | Close and kill that CLI |
| Bad model, oversize body, `max_tokens` too high, or a rate or concurrency limit | Local 4xx, nothing sent upstream |
| Unknown beta | Dropped |
| TLS pin mismatch or redirect | Local 502, no retry |
| Grant expired | Local 401, then fence at the local cap |
| Authority deny or unknown | Fence |
| Partial cleanup, or agent restart | `quarantined` with the permit held (`native_session.py:619-621`) |
| `/login` inside the panel | The CLI uid has no egress, so it fails |
| Attach flood | Caps apply |

## 6. Migrations and config gates

- **App migration.** `0029` is reserved and unapplied, and its `kind` CHECK allows only
  `create|renew` (`c4ed45f21:app/drizzle/0029_native_session_operations.sql:27`). Add a new reserved
  migration with `profile_id` (CHECK over the two ids) and kind `stop`, following 0029's trigger
  pattern. Do not apply it without sign-off.
- **App env.** The panel descriptor, its SHA256, its policy UUID and `EZIL_NATIVE_PANEL=1` are **new
  environment variables, so the owner must approve them first.** Existing `NATIVE_DEPLOYMENT_ENV` is
  unchanged.
- **Host `agent.json`.** Add `nativePanel: "enabled"`, `nativePanelRuntimePin` and a witness version
  that includes the panel checks.
- **Worker.** Reuse `deps.enabled`.

## 7. Tests

**Host:**
- closed panel parse;
- both digests pinned, original unchanged;
- task renew still refused;
- panel renew rotates without a respawn;
- stop fences.

**Bridge:** one test per violation in §2, plus a mutation run where removing any check fails a test.

**Peer:** a foreign pid namespace, an old boot and a stale generation are all refused.

**Allowlist:** a guest-env canary never appears in the spec.

**Relay:**
- model pins;
- beta parity;
- `max_tokens` and body caps;
- TLS pin;
- grant rotation;
- receipts per class;
- logs grepped for `ezg_` and body bytes.

**Worker:** the panel `bindsToClaims` variant.

**App:** create, renew and stop, and "a task ACK never marks the panel ready".

**Streaming proof** (fake Gateway emitting delayed SSE):
- the guest receives the first `stream_event` before the upstream ends;
- stdout is byte-exact and in order;
- a slow reader stays within 1 MiB;
- SIGINT or socket close aborts upstream within 1 s.

Repeat the proof with the real 2.1.334 binary in the kernel fixture.

**Kernel witness (Lane 1):**
- the `skuid` egress split;
- the `/workspace` idmap: write and git commit;
- the inode identity check;
- the CLI cannot read the grant;
- the guest cannot reach the relay;
- the CLI cannot reach `10.200.0.2`.

**First real smoke (owner):**
- a fresh guest profile with no `~/.claude` credentials;
- opening the panel shows no vendor sign-in;
- one prompt;
- the settlement shows the offered model;
- at least one foreground and one small/title settlement, with distinct request ids;
- no `ezg_` or local cap anywhere in the guest filesystem, env or `/proc`;
- desktop stop yields a complete cleanup receipt.

## 8. Not verified from source

- **Resolved in a local lab on 2026-12-04: the sign-in gate follows the CLI.** Setup:
  - official 2.1.334, gallery layout, noexec extensions tmpfs, wrapper set only in the Machine layer;
  - the wrapper exported `ANTHROPIC_BASE_URL` (a 127.0.0.1 mock) and `ANTHROPIC_AUTH_TOKEN` (lab-only)
    before exec;
  - no stored login.

  Results:
  - `auth status --json` reported `loggedIn: true` (`apiProvider: firstParty`).
  - The panel showed the composer, not "How do you want to sign in?".
  - The model chip read "Opus 5.5 Medium".
  - "say ok" sent `POST /v1/messages?beta=true` (Bearer, `stream:true`, `claude-opus-5-5`) and
    rendered "ok".

  The extension passes the CLI's auth status to the panel unchanged, so whatever channel supplies the
  CLI's auth environment (option A's relay or option B's host-launched CLI) decides the gate. Evidence:
  `EZiL-OS.worktrees/claude-launch-gm-8c47ee/.lab-panel/shots/env2-*.png` and
  `run/20261204T115607Z-env-wrapper-machine-gallery/`.
- The extension's spawn argv and env, `--resume` behaviour, and its IDE lockfile and history.
- The env names for the model, small model and max output on 2.1.334, and whether all small-model
  calls go through `ANTHROPIC_BASE_URL`.
- The Gateway c9 contract: multiple requests per grant, allowed models, the settlement record, the
  request-id header and revocation.
- Private Core internals (`createInstalledCliWire`, its relay) and whether a relay-only mode exists.
- Whether the desktop container uses a user namespace (this affects socket permissions), and whether
  `meta skuid` and the inode cwd check work on the production kernel.
- `d8373b37`, cited as the accepted descriptor, resolves to unrelated release commit #400 (R156). No
  native descriptor was found under that SHA.

## 9. Needs the Gateway repo, Lane 1 or owner sign-off

**Gateway:**
- a panel policy UUID covering `claude-opus-5-5` and the small model, 128k `max_tokens`, adaptive
  thinking and `effort-2025-11-24`;
- multiple streamed requests per grant;
- per-request settlement records with a request id and the class;
- grant revocation;
- a production origin;
- a renewable or longer grant, if possible.

**Lane 1 (AMI/host bake):**
- the panel artifact (Node + CLI 2.1.334 from the vendor);
- `runc`;
- the `agent.json` keys;
- the qualification timer and witness;
- the socket directory.

**Owner sign-off:**
- the panel policy, a new UUID and the tool list;
- a public relay or a Core export;
- no CLI internet in v1;
- renewal tied to an open tab;
- budget and wall limits;
- the new env vars;
- ambient guest drive;
- loss of IDE, history and resume;
- tools on the native rootfs.

## 10. Composition

- `c4ed45f21` has the app outbox, runtime service, `accepted-policy` and `production.ts`.
  `04c33d160` has the host Node pin and the rootfs fixes `077f17815` and `3e249634d`. They diverge at
  `808771b1d`, and **neither has both**.
- Both diverge from `c3a46bb`'s lineage (`vendor_cli.py`, the wrapper, `0e396e5ca`) at `93a5b5e0`.
- Merge both tips onto `c3a46bb`. Then re-check `POLICY_DIGEST` `669f2e04…`, the 2.1.310 pins and
  the vendor sha `38f89b5a…`.
