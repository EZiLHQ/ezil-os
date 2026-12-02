# Threat model: EZiL-OS

Maintained by the EZiL-OS maintainers and derived from the project's public SECURITY.md. Last reviewed 2026-12-02.

## What this project does and where untrusted input enters
EZiL-OS gives each signed-in user a real Linux computer with a desktop, browser and editor, streamed to a web browser.
A computer runs either as a Cloudflare container or on its own AWS EC2 host. Source is TypeScript (Bun and Node), plus
the Python 3 host agent for AWS computers. Untrusted input enters through:
- HTTP routes of the Next.js app in `app/src/app/api/` (including `/api/shell/*` and `/api/cron/*`) and the tRPC
  procedures in `app/src/server/`;
- the billing HTTP handlers in `app/src/server/billing/http/` (Stripe webhooks, usage ingest, host storage);
- the Cloudflare Worker in `worker/src/`:
  - preview and bridge requests, tokens, cookies and WebSocket relays;
  - the signed `/sandbox/:name/*` control routes;
  - the AWS routing in `worker/src/aws-*.ts`;
- the Git grant chain, which places a Git repository with a short-lived Git grant into a running computer:
  - the app routes `app/src/app/api/shell/code-preview-url/` and `app/src/app/api/shell/code-git-access/`, which check
    the user and computer and request a grant through `app/src/server/git/access.ts`;
  - `app/src/server/lib/compute/repo-open.ts`, which signs and forwards it;
  - the Worker receivers `worker/src/repo-open.ts` and `worker/src/repo-grant.ts`;
  - `worker/repo-open/stage.py` and `supervise.py`, which run inside the computer, and the Git credential helper they
    generate;
- the app-side AWS lifecycle authority:
  - the sessionless host endpoints under `app/src/app/api/compute/aws/` (enrolment, pool claims, native and runtime
    authority, storage);
  - `app/src/app/api/internal/computers/`;
  - `app/src/server/lib/compute/`, which checks instance identity and fencing, changes placement and lease state, and
    issues tunnel and control material;
- the AI credential delivery route (`/sandbox/:name/ai-credential`) and the computer move routes
  (`/sandbox/:name/migrate/*`);
- the AWS host agent in `infra/host-agent/` (leases, enrolment, the edge and the tunnel supervisor);
- the local-mode launchers `deploy/launcher/ezil-os.sh` and `deploy/launcher/ezil-os.ps1`, published as release
  assets. They read the user's arguments and environment, run Docker and start the local host on the user's machine;
- the AWS operator scripts in `deploy/aws/` (AMI rebuild, promotion and release rebase). They read release manifests,
  local configuration and AWS API responses, and they change stacks, IAM roles and launch templates;
  `--namespace prd` selects production;
- the built-in AI extension in `extensions/ezil-models/`, installed in every desktop. It sends the delivered AI proxy
  token, with the user's chat content, to the AI gateway;
- the macOS app in `macos-electron/` and its VS Code connector in `extensions/ezil-vscode/` (an internal Apple Silicon
  preview): remote web content in its sandboxed renderers, IPC from the shell frame, the local management HTTP and
  WebSocket routes, and the provider credentials it keeps in the Keychain. Its security model is in
  `docs/NATIVE-MAC.md`;
- the browser sidecar in `worker/sidecar/` (verbs sent by the Worker);
- the desktop shell in `shell/` (messages between windows and the host page);
- the `sdk/` client and the `mcp/` connector (responses from the service, tool arguments).

## Components that matter most / least
- **Most:**
  - authentication and authorisation in `app/src/server/auth/`;
  - `worker/src/hmac.ts` (signed, short-lived preview tokens and v2 request signatures);
  - cookie handling for the editor bridge, and `worker/src/preview-bridge.ts`;
  - `worker/src/sandbox-control.ts`;
  - the whole Git grant chain above, from the app routes to `worker/repo-open/`;
  - AI credential delivery, and `extensions/ezil-models/`, which carries the credential;
  - the AWS computer authority on both sides: `worker/src/aws-*.ts`, the app-side lifecycle authority above, and
    `infra/host-agent/`;
  - the AWS infrastructure definitions: `infra/app-computers/` (VPC, security groups, EC2 and EBS lifecycle, IAM
    roles, KMS keys and the lifecycle authority secret) and `infra/workspace-store/` (the checkpoint bucket and its
    IAM policy);
  - the AWS operator scripts in `deploy/aws/`, which apply those definitions and host images to production;
  - `worker/sidecar/`;
  - the AWS computer database schemas in `docs/aws-computers/sql/` (`*.sql.txt`, which `deploy/aws/` applies to
    production). They hold row-level security and the ownership, fencing and attestation constraints on AWS
    computer state;
  - billing: all of `app/src/server/billing/`, which includes the HTTP handlers, `processor.ts` (which awards grants
    and paid access after a verified webhook) and `billing/v3/`, plus the billing migrations in `app/drizzle/`;
  - the cron routes.
- **Next:** `shell/`, `sdk/`, `mcp/`, and the macOS app (`macos-electron/` and `extensions/ezil-vscode/`).
- **Lowest:** `local/`, `native/` and `deploy/launcher/` (local modes that run on the user's own machine).

**Out of scope:**
- tooling and packaging, not the service: `e2e/`, `artifacts/`, `docker/` (the pinned Neko build), the legacy macOS
  implementation in `macos/`, and `deploy/stage-local-runtime.sh` (release staging). The macOS bundle scripts in
  `macos-electron/scripts/` are in scope: they select, sign and verify what goes into the app;
- the prose and evidence in `docs/`. `docs/aws-computers/sql/` is the exception: it is in scope, as above;
- vendored or packaged upstream software listed in `ATTRIBUTIONS.md` (Chrome, code-server, Neko, Guacamole and
  similar). Report those upstream. A weakness in how EZiL configures one of them that makes it exploitable here is in
  scope.

## How to exercise it
- **TypeScript:** run `bun test` in `worker/`, `sdk/`, `mcp/`, `local/`, `native/`, `tools/` and
  `extensions/ezil-models/`, and `bun run test` (vitest) in `app/`.
- **Host agent:** `python3 infra/host-agent/test/run-offline.py` runs its Python unit tests. A few of them need root,
  such as `test_native_session.CgroupOciPath`, which creates a directory under `/sys/fs/cgroup`. They fail in an
  unprivileged container; that is expected and is not a finding. CI does not run this suite. It runs a selected set
  of host checks, mostly of the systemd unit files, with `sudo -E bash infra/host-agent/test/test-units.sh`.
- **AWS infrastructure:** CI runs `npm ci` in `infra/app-computers/` and then `bash tools/test.sh infra` (typecheck,
  tests and an offline synth). The scan image does not install these dependencies, so review `infra/app-computers/`
  and `infra/workspace-store/` as source.
- **AWS operator scripts:** `python3 -B deploy/aws/mum/tests/offline_suite.py` runs the `deploy/aws/mum/` suite
  against local doubles of the provider commands, with the AWS configuration and credential files set to
  `/dev/null`. CI runs parts of it (`deploy/aws/mum/tests/lower_attestation_schema.py` and `registry33.py`) and the
  `deploy/aws/os-staging/` unit tests. Do not run the scripts in `deploy/aws/` directly: even their dry run calls AWS.
- **macOS app:** CI runs `npm --prefix macos-electron run check`, `npm --prefix macos-electron test` and
  `bun test extensions/ezil-vscode/tests` on a macOS runner (`.github/workflows/macos-internal.yml`). The scan image
  installs neither, because the Electron postinstall downloads Electron, so review them as source.

Except where noted above, the dependencies for these suites are installed in the image. The scan environment has no
database, cloud account or Docker socket, so tests that need one (for example `worker/src/*.container.test.ts`) will
fail; that is expected. Reproducers should be unit-level or local-process demonstrations. Do not call any hosted
EZiL, Cloudflare, Vercel, Supabase or AWS service.

## How you rate severity
- **Critical:**
  - escaping a user's container or host;
  - reaching another user's computer, files or workspace checkpoint;
  - obtaining another user's Git grant, AI credential or session;
  - forging or bypassing the signed preview token, a v2 request signature or the sandbox-bound editor cookie;
  - unauthenticated access to code-server;
  - making the host agent act for a computer other than the one it was leased;
  - an infrastructure definition in `infra/`, or an operator script in `deploy/aws/`, that exposes a host, a
    credential or the checkpoint store to the Internet or to another user;
  - remote code execution on the Worker, the app or a host.
- **High:**
  - an authentication or authorisation bypass in app routes, tRPC procedures or cron routes;
  - a sidecar verb that runs outside the closed allowlist;
  - secrets disclosed to an unauthorised party;
  - in the macOS app, remote web content that reaches Node.js, the IPC bridge or the management routes, or reads the
    stored provider credentials;
  - accepting a forged billing webhook, or getting paid credits or a plan without paying.
- **Medium:**
  - cross-site scripting or request forgery with a demonstrated path to user impact;
  - telemetry that carries identities, file contents, secrets or full URLs;
  - denial of service from a single small request.
- **Low:** hardening gaps with no demonstrated impact on the above.

Prefer findings that come with a failing test or a minimal reproducer. Patches should be minimal and include a
regression test.

## Anything to leave alone
These are deliberate and documented in SECURITY.md, or for the macOS app in `docs/NATIVE-MAC.md`:
- Running arbitrary code inside the user's own container is the product, not a vulnerability.
- In the macOS app, project commands, terminals and extensions run with the Mac user's own permissions. That is
  trusted native development, not a containment boundary.
- `code-server --auth none` inside the container is gated by the bridge and its signed cookie. Only reaching it without
  that cookie is a finding.
- `GET /health` and `GET /sandbox/:name/status` are unauthenticated by design and return no user data.
- Missing hardening headers, TLS grades, and scanner output with no demonstrated impact.
- Denial of service by brute volume against a hosted deployment.
- Findings that need a compromised Cloudflare, Vercel, Supabase or AWS account, or physical access.
