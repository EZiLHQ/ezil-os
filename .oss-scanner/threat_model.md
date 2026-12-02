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
- `repo-open` and `repo-grant` (`worker/src/repo-open.ts`, `worker/src/repo-grant.ts`). They place a Git repository,
  with a short-lived Git grant, into a running computer;
- the AI credential delivery route (`/sandbox/:name/ai-credential`) and the computer move routes
  (`/sandbox/:name/migrate/*`);
- the AWS host agent in `infra/host-agent/` (leases, enrolment, the edge and the tunnel supervisor);
- the browser sidecar in `worker/sidecar/` (verbs sent by the Worker);
- the desktop shell in `shell/` (messages between windows and the host page);
- the `sdk/` client and the `mcp/` connector (responses from the service, tool arguments).

## Components that matter most / least
- **Most:**
  - authentication and authorisation in `app/src/server/auth/`;
  - `worker/src/hmac.ts` (signed, short-lived preview tokens and v2 request signatures);
  - cookie handling for the editor bridge, and `worker/src/preview-bridge.ts`;
  - `worker/src/sandbox-control.ts`;
  - `repo-open` and `repo-grant`;
  - AI credential delivery;
  - `infra/host-agent/`;
  - the AWS infrastructure definitions: `infra/app-computers/` (VPC, security groups, EC2 and EBS lifecycle, IAM
    roles, KMS keys and the lifecycle authority secret) and `infra/workspace-store/` (the checkpoint bucket and its
    IAM policy);
  - `worker/sidecar/`;
  - the billing HTTP handlers;
  - the cron routes.
- **Next:** `shell/`, `sdk/`, `mcp/`.
- **Lowest:** `local/` and `native/` (local developer modes).

**Out of scope:**
- tooling and packaging, not the service: `e2e/`, `artifacts/`, `docker/`, `macos/`, `macos-electron/`, `deploy/`,
  `docs/`, `extensions/`;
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

Dependencies for the TypeScript and Python suites above are installed in the image. The scan environment has no database, cloud account or Docker socket, so
tests that need one (for example `worker/src/*.container.test.ts`) will fail; that is expected. Reproducers should be
unit-level or local-process demonstrations. Do not call any hosted EZiL, Cloudflare, Vercel, Supabase or AWS service.

## How you rate severity
- **Critical:**
  - escaping a user's container or host;
  - reaching another user's computer, files or workspace checkpoint;
  - obtaining another user's Git grant, AI credential or session;
  - forging or bypassing the signed preview token, a v2 request signature or the sandbox-bound editor cookie;
  - unauthenticated access to code-server;
  - making the host agent act for a computer other than the one it was leased;
  - an infrastructure definition in `infra/` that exposes a host, a credential or the checkpoint store to the Internet
    or to another user;
  - remote code execution on the Worker, the app or a host.
- **High:**
  - an authentication or authorisation bypass in app routes, tRPC procedures or cron routes;
  - a sidecar verb that runs outside the closed allowlist;
  - secrets disclosed to an unauthorised party;
  - accepting a forged billing webhook, or getting paid credits or a plan without paying.
- **Medium:**
  - cross-site scripting or request forgery with a demonstrated path to user impact;
  - telemetry that carries identities, file contents, secrets or full URLs;
  - denial of service from a single small request.
- **Low:** hardening gaps with no demonstrated impact on the above.

Prefer findings that come with a failing test or a minimal reproducer. Patches should be minimal and include a
regression test.

## Anything to leave alone
These are deliberate and documented in SECURITY.md:
- Running arbitrary code inside the user's own container is the product, not a vulnerability.
- `code-server --auth none` inside the container is gated by the bridge and its signed cookie. Only reaching it without
  that cookie is a finding.
- `GET /health` and `GET /sandbox/:name/status` are unauthenticated by design and return no user data.
- Missing hardening headers, TLS grades, and scanner output with no demonstrated impact.
- Denial of service by brute volume against a hosted deployment.
- Findings that need a compromised Cloudflare, Vercel, Supabase or AWS account, or physical access.
