# OS billing staging on AWS

Source-only safeguards and unresolved GitHub activation gates are documented in
[OS source provenance](../../../docs/OS-CICD-PROVENANCE.md) and the
[activation proposal](../../../docs/OS-CICD-ACTIVATION.md). This patch is based on
canonical S, not main. `build TAG` requires a clean checkout and exact SHA=HEAD,
builds app/runtime from one Git snapshot and emits `TAG.source.json`; upload
checks its target and hashes. Existing `install TAG` keeps the legacy two-archive
contract and does **not** verify a source receipt.

The optional `install-verified TAG APPROVED_SHA RECEIPT_SHA256` is staging-only
and pins instance `i-014810524754b9ed0`, Name `ezil-os-billing-staging-host`, env
`billing-staging`, VPC `vpc-0f6bc19fdfd4209aa` and bucket
`ezil-main-preview-artifacts-452630323510-aps1`. It verifies receipt and image
before replacement. Runtime SHA is checked **after replacement and timer stops**:
failure prints candidate/prior identities, no success, and leaves stopped timers
stopped for release-owner recovery. Inspect the SSM command and container,
restore the reviewed app/runtime pair or repair the candidate, verify health and
source, then restore the reviewed timer set. Prior observed metadata is not a
rollback artifact receipt; legacy fallback is never automatic.

The reusable GitHub candidate scaffold is disabled, without a release branch,
delivery role, caller, credentials or deployment. Nothing in this runbook update
authorizes an install, paid build, access/policy change or release. Main's
production safeguards must be preserved during eventual owner-led reconciliation;
this S staging tool refuses `OS_ENV=production` and imports no production workflow.


Author-only runbook for `https://os-staging.ezil.work`: a new x86_64 t3.medium
running Amazon Linux 2023 in Mumbai (`ap-south-1`). Caddy publishes TCP 80/443;
Next listens only on the Compose network at `web:3000`. Caddy persists TLS state
in named volumes, disables its admin endpoint, and limits request bodies to 2MB.
Database and auth use the self-hosted Supabase PREVIEW stack; login uses Auth0
at `id.ezil.work`. This recipe changes no Vercel configuration or production host.

The same scripts deploy **production** with `OS_ENV=production`; unset `OS_ENV`
keeps exactly the staging flow below. See [Production](#production-os_envproduction)
and the ordered production runbook at the end of `INFRASTRUCTURE.md`.

## S9b host prerequisites and founder steps

1. Provision the staging instance, stable public IP and a non-production Name
   tag. S9b must enable IMDSv2 with **HTTP PUT response hop limit 2** so Docker
   can use instance-role credentials. No `extra_hosts` entry is required.
2. S9b installs/enables Docker, Docker Compose **>=2.30.0**, AWS CLI v2, Python 3,
   curl, gzip, tar, util-linux/flock and SSM Agent on AL2023. Compose's version
   is checked on install. Permit ingress 80/443; use SSM for administration.
3. Grant the host role Secrets Manager GetSecretValue on
   `ezil-os/billing-staging/app`, S3 GetObject on the chosen bucket's
   `os-staging/images/*`, and SSM managed-instance permissions. Grant scoped
   KMS decrypt if a customer-managed key is used. The author needs S3 PutObject,
   EC2 DescribeInstances and SSM SendCommand/GetCommandInvocation permissions.
4. Establish private host-to-PREVIEW Postgres access and HTTPS access to PREVIEW
   auth/API, Auth0, Stripe, the Worker, S3, Secrets Manager and Caddy image/ACME
   services. Match S9b's chosen bucket to any VPC endpoint policy.
5. Founder: set DNS A `os-staging.ezil.work` to the staging public IP; remove a
   stale AAAA record. In Auth0, allow callback
   `https://os-staging.ezil.work/auth/auth0/callback`, logout URL
   `https://os-staging.ezil.work/login`, and web origin
   `https://os-staging.ezil.work`. Preserve existing production allowlist entries.
6. Populate the Secrets Manager JSON with PREVIEW and Stripe test credentials.
   `AUTH0_SECRET_ID` is the Auth0 client secret value consumed by existing code,
   despite its name. Supply all other values as nonempty JSON strings with no
   surrounding whitespace. `EZIL_AWS_LIFECYCLE_DEPLOYMENTS` accepts a JSON object
   keyed by region or its legacy JSON string form. The shared staging and
   production installer checks either form, and `render-env.py` renders an object
   as one compact JSON string in `app.env` for the existing Node reader.
   Lifecycle writers preserve the stored form. Use the string form until every
   active and rollback installer, renderer, and other secret consumer used
   for that environment has been verified against the object form.
   Source prototype, not deployed: in staging only, the secret's
   `<region>.releases` alone may instead hold the `release-registry/compact-1`
   envelope (`deploy/aws/mum/REGISTRY-CODEC.md`). Production refuses it in both
   `render-env.py production` and the installer's secret check (before load,
   whatever the image label or runtime renderer). `render-env.py` (self-contained, it
   ships alone in the runtime bundle) strictly expands it to the exact legacy
   list before it writes `app.env`, so the rendered bytes equal those of the
   equivalent legacy secret and the app never sees the envelope. A string map
   holding an envelope renders as the object form would; anything else keeps
   its exact bytes. `install-host.sh` counts an envelope's records on the
   secret only, and then, before load, extraction or any timer stop, requires
   the checksum-verified runtime bundle's `render-env.py` to carry exactly one
   `RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)` line. The
   rendered `app.env` must hold a legacy list. Records are never trimmed,
   dropped or garbage-collected for a rollback. While the secret is compact, a
   pre-codec release is not a rollback target and every install of one is
   refused. At exactly 48 records, a rollback to the c47db3b5 (48-record)
   reader first restores the exact legacy secret, either by converting it back
   to byte-identical legacy content or by moving AWSCURRENT back to the
   original version; only then is the c47db3b5 app installable again. At 49 or
   more records, a rollback keeps every record and uses a codec-aware app.
   `install-host.sh` renders exactly once, before load, extraction or any timer
   stop: it runs the checksum-verified runtime bundle's own `render-env.py`
   (`render-env.py ENV --output-dir DIR`) into a private temporary directory,
   checks that `app.env` with the rendered-path guard, and after the timers stop
   installs those same `app.env`/`cron.env` bytes atomically (0600), with no
   second secret read. `render-env.py` reads the SecretString strictly (no
   duplicate keys, finite numbers only) and refuses any `app.env` line of
   65,536 bytes or more (Docker Compose `format: raw`), so the lifecycle value is
   at most 65,504 bytes, legacy or expanded.

Required JSON key names (values deliberately omitted; `render-env.py` REQUIRED):
```text
NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY SUPABASE_DATABASE_URL AUTH0_CLIENT_ID AUTH0_SECRET_ID
STRIPE_SECRET STRIPE_PUBLISHABLE_KEY STRIPE_WEBHOOK_SECRET CRON_SECRET
BILLING_USAGE_HMAC_SECRET
```
Optional key names (`render-env.py` OPTIONAL; the app treats the Cloudflare
desktop pair as optional too):
```text
CLOUDFLARE_GUACAMOLE_WORKER_URL CLOUDFLARE_GUACAMOLE_HMAC_SECRET
BILLING_TAB_ENABLED PRICING_PAGE_ENABLED CHECKOUT_ENABLED BILLING_ENFORCEMENT
EZIL_AWS_COMPUTERS_ENABLED EZIL_AWS_CANARY_USER_IDS EZIL_AWS_CANARY_SINCE
EZIL_AWS_USER_MONTHLY_HOURS EZIL_AWS_GLOBAL_MONTHLY_HOURS
EZIL_AWS_USER_MONTHLY_EGRESS_GB EZIL_AWS_GLOBAL_MONTHLY_EGRESS_GB
EZIL_AWS_KILL_SWITCH EZIL_AWS_ENROLL_URL EZIL_AWS_WAKE_MODE
EZIL_AWS_LIFECYCLE_USERDATA_NONCE EZIL_AWS_BROWSER_ZONE
EZIL_AWS_IDENTITY_CERTS EZIL_AWS_PLUS_PLAN_IDS EZIL_AWS_LIFECYCLE_DEPLOYMENTS
EZIL_AWS_LIFECYCLE_AUTHORITY_SECRET AWS_REGIONS AWS_MAX_RUNNING
BILLING_FUNDING_URL BILLING_FUNDING_HMAC_SECRET
EZIL_OS_FEEDBACK EZIL_OS_FEEDBACK_SCREENSHOTS FEEDBACK_PILOT_EMAILS FEEDBACK_ADMIN_EMAILS FEEDBACK_SMTP2GO_API_KEY
EZIL_AWS_MAX_RUNNING_AP_SOUTH_1 EZIL_AWS_APP_CALLER_ROLE_ARN_AP_SOUTH_1
EZIL_AWS_MAX_RUNNING_US_EAST_1 EZIL_AWS_APP_CALLER_ROLE_ARN_US_EAST_1
```
Staging refuses production values: any value containing `db.ezil.work` or
`10.63.20.252`, and Stripe live keys (`pk_live_`, `sk_live_`, `rk_live_`).
`aws-config.ts` and `aws-clients.ts` derive the last two name families using the
uppercase region with underscores. The renderer accepts only those families
with the app's region grammar, plus the exact names above. Identity certs,
Plus plan IDs and lifecycle deployments serve adjacent modules. `AWS_REGIONS` and
`AWS_MAX_RUNNING` are also required by admission when AWS computers are enabled.

## Build, upload, install, smoke

Run from an authorized workstation, with a new TAG for each build. Export the
public build inputs `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (matching runtime
`STRIPE_PUBLISHABLE_KEY`; current app code reads Stripe's runtime name).
Export `GIT_SHA` as the full source SHA, or let the script read Git HEAD.
Build only the intended checkout: the SHA does not describe uncommitted changes.
The builder needs package registries/base images and Google Fonts network access.
```bash
bash deploy/aws/os-staging/deploy.sh build TAG
# Export OS_STAGING_ARTIFACT_BUCKET and OS_STAGING_INSTANCE_ID from S9b outputs.
bash deploy/aws/os-staging/deploy.sh upload TAG
bash deploy/aws/os-staging/deploy.sh install TAG
bash deploy/aws/os-staging/deploy.sh smoke
```
Every command with an instance ID checks its Name tag and refuses `prod`
(case-insensitive) or a missing Name. Install/smoke require an instance ID.
Artifacts remain in this directory's `artifacts/`; do not commit them.
Upload uses conditional S3 writes and AES256 encryption under
`os-staging/images/TAG.*`. The checksum marker is uploaded last and covers both
the image and runtime bundle. A partial upload needs a fresh TAG.
Install downloads/verifies both, loads the image, updates `/opt/ezil-os-staging`,
renders root-owned mode-0600 env files, recreates Compose and enables timers.
SSM failure/timeouts fail locally; inspect the printed command ID before retrying.
Compose's wait confirms running containers, not application readiness.

The root Docker context copies `app/` build inputs plus only
`native/src/contract.ts` and its `surfaces.ts` dependency. The shell bundle is
already committed in `app/public/os`; no `shell/` build is needed. `deploy.sh`
copies `app/.dockerignore` next to a temporary Dockerfile as
`Dockerfile.dockerignore`, since Docker ignores app-level ignores with a root
context. It excludes env files, dependencies, build outputs and tests.
Bun 1.3.14 matches workflows; `bun run build` runs `next build --webpack`.
Runtime uses Node 22, a non-root user and `next start`; no migrations run.

Compose `format: raw` preserves `$`, quotes, hashes and backslashes. No Next
`.env` files are included: `@next/env` would need `\$`, while these values enter
`process.env` directly and must remain raw. Never source the generated files.
`cron.env` uses systemd quoting and contains only CRON_SECRET (minimum 32 chars).
Timers match Vercel UTC schedules: telemetry 03:17 daily, reap 04:08 daily,
billing sweep every minute. Persistent timers catch up once after downtime.
Each curl has a 50-second limit; cancellation does not cancel server-side work.

## Reading the web logs

Run these on the host through SSM (Session Manager or `AWS-RunShellScript`) as root. The names below are
staging's; a production host (`OS_ENV=production`) uses `ezil-os-production-web-1` and
`/var/log/ezil-os-production` (install-host.sh derives both from the environment).

**Live log** (the current container, since its last recreate):
```bash
docker logs --timestamps --since 2h ezil-os-staging-web-1 2>&1 | less
docker logs --timestamps ezil-os-staging-web-1 2>&1 | grep '"event":"pool-replenish"'
```
Compose keeps json-file logs of 50 MB x 5 files per container. Every
`--force-recreate` deletes them: install, plus the release-gate close and open
re-renders.

**Snapshots** (earlier containers):
- `install-host.sh` writes the outgoing web container's log to
  `/var/log/ezil-os-staging/web-<UTC yyyymmddThhmmssZ>.log.gz` just before it
  recreates the container. The file is root-only (mode 0600).
- The lead's release-gate re-renders (`deploy-app.sh`) do the same before each of
  their recreates, once `deploy-app.r5.patch` is applied. Until then, the gate
  windows are not snapshotted.
- Snapshots older than 7 days are pruned at the next snapshot.
- A failed snapshot prints `Web log snapshot skipped` and never blocks the install.
- Each snapshot covers one container's lifetime, so read them in order with the
  live log to follow a whole day:
```bash
ls -l /var/log/ezil-os-staging/
zcat /var/log/ezil-os-staging/web-20261029T080003Z.log.gz | grep '"event":"pool-host-readiness"'
zcat /var/log/ezil-os-staging/web-*.log.gz | grep 'ai-outbox'   # files sort by time
```

**Pool lines** are single-line JSON. Steady state is quiet:
- `pool-replenish`: one line per minute pass only when something changed. That
  means a dispatch, a retirement, slow hosts, a failed pass (`"failed":true`),
  the first good pass after a failed one (the recovery line), or a per-class
  target/spares change. Otherwise at most one `"heartbeat":true` line every
  15 minutes.
- `pool-host-readiness`: an `enrolled` line for each enroll while the host row
  is still `booting` (normally once; a host that re-enrolls before it is ready
  logs again), and one `ready` line for the host's first ready. Once a host is
  ready, its five-minute heartbeat refreshes and re-enrolls are silent. Every
  `*_rejected` line is kept, as a warning.

## Health, rollback and teardown

`/api/health` now returns `{"ok":true,"sha":...}`. Staging smoke requires HTTP 200
and prints `EZIL_GIT_SHA` from the running container via SSM (its failure message
still predates the route). Production smoke also requires the served SHA to equal
the container's.
For rollback, run `install PREVIOUS_TAG`; keep its image, runtime bundle and
checksum. This restores code/config, not prior Secrets Manager values or schema.
Failed installs may leave timers stopped; fix/reinstall or roll back promptly.
For teardown, stop/disable the three `ezil-os-staging-*.timer` units and their
services, run Compose down with `--env-file /opt/ezil-os-staging/compose.env`,
then remove this host's units, env files and optional Caddy volumes. S9b removes
the staging instance, IP, DNS and dedicated IAM/network resources. Retire only
the staging secret/artifacts when no rollback is needed; preserve PREVIEW data.

### OAuth consent keys (staging only): enable and roll back in this order

`render-env.py` accepts three staging-only keys for `/oauth/consent`
(`app/src/server/auth/oauth-consent.ts`). They are all-or-nothing, and production
refuses them:
- `EZIL_OAUTH_CONSENT_ENABLED`: exactly `true`.
- `EZIL_OAUTH_CONSENT_CLIENT_ID`: the Chat OAuth client ID, as a canonical lower-case UUID.
- `EZIL_OAUTH_CONSENT_REDIRECT_URI`: exactly `https://chat.ezil.work/auth/callback`.

Without them, the page and its decision route answer 404.

A tag built before this allowlist ships a `render-env.py` that refuses these keys
("Unknown key refused"). Install renders only *after* it has stopped the timers.
Before that, it reads the secret only for the release-registry guard, never to
check key names. So installing such a tag while the keys are in the secret fails
with the timers left stopped. This applies to the rollback
tag `stage-472-own-window-76e11d71-r2-20261204` and to any other lane's tag cut
without this change. The order below is the only guard:

- **Enable:**
  1. Install a build carrying this allowlist, with the keys absent. Consent stays off.
  2. Add the three keys to the secret.
  3. Reinstall the same tag. `install TAG` re-renders `app.env`.
- **Roll back** (to the r2 tag, or any tag without the allowlist):
  1. Remove the three keys from the secret first.
  2. Then run `install stage-472-own-window-76e11d71-r2-20261204`, or the other tag.
- **Consent only, off:** remove the three keys, then reinstall the current tag.

While the keys are in the secret, every staging install must use a tag that
carries the allowlist.

### QA password sign-in keys (staging only)

`render-env.py` accepts two staging-only keys for `/auth/qa/password`
(`app/src/server/auth/qa-password-consent.ts`), a QA-only sign-in into the
consent page above for two existing, pinned accounts. They are both-or-neither,
production refuses them, and they need the three consent keys and
`NEXT_PUBLIC_SUPABASE_URL=https://13-203-99-168.sslip.io`:
- `EZIL_QA_PASSWORD_SIGNIN`: exactly `enabled`.
- `EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS`: exactly two distinct
  `<lower-case uuid>=<lower-case email>` pairs, comma-separated, no spaces.

Without them the route answers 404. It also requires the public origin
`https://os-staging.ezil.work` and an image built with that same
`NEXT_PUBLIC_SUPABASE_URL`, since Next bakes the build-time value into the
client the route signs in with. Enable and roll back in the same order as the
consent keys: a tag without this allowlist refuses the two keys, so remove them
from the secret before installing such a tag.

### Retained boot allowance (staging only): enable and roll back in this order

`EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE` lets one owner reopen one existing AWS
computer while `EZIL_AWS_KILL_SWITCH=1` stays on
(`app/src/server/lib/compute/aws-stage-retained-boot.ts`). Its value is exactly:

```text
{"schemaVersion":1,"ownerUserId":"<lowercase uuid>","computerId":"<lowercase uuid>"}
```

`render-env.py` accepts it only for staging, and only beside
`EZIL_AWS_ENROLL_URL=https://os-staging.ezil.work/api/compute/aws/enroll`.
Production refuses it. The app ignores it unless all of these hold:
- the kill switch is on;
- the ask is that owner's own cookie-session, same-origin desktop or Code open
  from `https://os-staging.ezil.work`;
- the placement is that computer's `STOPPED` Mumbai row: no lifecycle job, the
  deployment's recorded lower, no forward or reverse move, no capacity demand;
- in pool mode, its host was released (`last_error = pool_released`).

Admission removes only the `kill_switch` reason. Capacity, caps, billing,
ownership, the lease compare-and-swap and idempotency still refuse as usual. The
boot is cold onto the retained volume: no pool adoption, no replenish, no
durable demand. Restart, switches, `computer.start`, delegated calls, new
computers, resizes and every other owner or computer stay paused.

A tag built before this key ships a `render-env.py` that refuses it ("Unknown
key refused"), after install has stopped the timers. So:

- **Enable:**
  1. Install a build carrying this key with the key absent.
  2. Add the key to the secret.
  3. Reinstall the same tag.
- **Roll back** to any tag without this key:
  1. Remove the key from the secret first.
  2. Then run `install <that tag>`.
- **Allowance only, off:** remove the key, then reinstall the current tag. With
  the key absent, the pause applies to that computer again.

## Production (`OS_ENV=production`)

Export `OS_ENV=production` for every command. Production never reads the
`OS_STAGING_*` variables; anything other than unset, `staging` or `production` is
refused. The founder/lead order (stacks, DB access, secret, DNS, cutover) is in
`INFRASTRUCTURE.md`; this section lists what the scripts do differently.

| | staging (default) | production |
|---|---|---|
| Instance | `OS_STAGING_INSTANCE_ID`; Name must not contain `prod` | `OS_PRODUCTION_INSTANCE_ID`; must be Name `ezil-os-prod-host`, tag `ezil:env=production`, VPC `vpc-040bdd6e09e35425f`, never DB host `i-09012068d96166828` |
| Artifacts bucket | `OS_STAGING_ARTIFACT_BUCKET`, never `ezil-main-prod-*` | pinned `ezil-main-prod-artifacts-452630323510-aps1` |
| S3 prefix / local dir | `os-staging/images/` / `artifacts/` | `os/images/` / `artifacts/production/` |
| Image, Compose project | `ezil-os-staging` | `ezil-os-production` |
| Host paths | `/opt/ezil-os-staging`, `/etc/ezil-os-staging` | `/opt/ezil-os-production`, `/etc/ezil-os-production` |
| Secret | `ezil-os/billing-staging/app` | `ezil-os/production/app` |
| Caddy site | `os-staging.ezil.work` | `os-prod.ezil.work, os.ezil.work` |
| Timers | all six `ezil-os-staging-*` | `ezil-os-production-*`: telemetry-maintenance, sandbox-reap, billing-session-sweep; the AWS three only when the secret has `EZIL_AWS_COMPUTERS_ENABLED` |
| Cron target | `https://os-staging.ezil.work/api/cron/*` | `https://os-prod.ezil.work/api/cron/*` (always) |
| Smoke | `https://os-staging.ezil.work/api/health`, HTTP 200 | `https://os-prod.ezil.work/api/health` (`smoke public`: `https://os.ezil.work`, after cutover); HTTP 200 from the instance's public IP serving the container's SHA. Run without an HTTP(S) proxy |

`render-runtime.py` derives the production `compose.yaml`, `Caddyfile` and cron
units from the checked-in staging files at build time; a rename that no longer
matches exactly once, an unknown cron file, or any surviving staging reference
fails the build. The host installer refuses a host that carries the other
environment's `/var/lib/ezil-os-*` directory, and production requires
`/var/lib/ezil-os-production/bootstrap.done`.

Production build inputs are pinned: `NEXT_PUBLIC_SUPABASE_URL=https://db.ezil.work`
(baked into the client bundle; a different API hostname needs a rebuild),
`NEXT_PUBLIC_SUPABASE_ANON_KEY` (the prod `ANON_KEY`) and a `pk_live_`
`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`. Build from a clean checkout of the frozen
main SHA and export it as `GIT_SHA`.
```bash
export OS_ENV=production GIT_SHA=FROZEN_MAIN_SHA
export NEXT_PUBLIC_SUPABASE_URL=https://db.ezil.work
export NEXT_PUBLIC_SUPABASE_ANON_KEY=... NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_live_...
bash deploy/aws/os-staging/deploy.sh build TAG
export OS_PRODUCTION_INSTANCE_ID=INSTANCE_ID_OUTPUT_OF_ezil-os-prod-host
bash deploy/aws/os-staging/deploy.sh upload TAG
bash deploy/aws/os-staging/deploy.sh install TAG
bash deploy/aws/os-staging/deploy.sh smoke          # os-prod.ezil.work
bash deploy/aws/os-staging/deploy.sh smoke public   # os.ezil.work, after cutover only
```

The production secret `ezil-os/production/app` uses the same key names as above.
`render-env.py production` additionally requires:
- `NEXT_PUBLIC_SUPABASE_URL` exactly `https://db.ezil.work`;
- `SUPABASE_DATABASE_URL` as
  `postgres://ROLE:PASSWORD@10.63.20.252:5432/postgres?sslmode=require`: the
  private Postgres listener (no HAProxy in production; `db-proxy.sh` stays
  staging-only) and no other query parameters (postgres.js would send them as
  startup parameters). `sslmode=require` encrypts but does not authenticate the
  self-signed server certificate. Which ROLE to use is an open DB-owner decision
  (see `INFRASTRUCTURE.md`);
- Stripe live keys: `STRIPE_PUBLISHABLE_KEY` `pk_live_`, `STRIPE_SECRET`
  `sk_live_` or `rk_live_`, plus the live `STRIPE_WEBHOOK_SECRET`;
- new `CRON_SECRET` (at least 32 characters) and `BILLING_USAGE_HMAC_SECRET`;
- no value containing a staging or preview reference (`os-staging.ezil.work`,
  `13-203-99-168.sslip.io`, `10.61.20.35`).

Paid plans are on at launch, so set the billing flags (`BILLING_TAB_ENABLED`,
`PRICING_PAGE_ENABLED`, `CHECKOUT_ENABLED`, `BILLING_ENFORCEMENT`) as the launch
decision says. Leave every `EZIL_AWS_*`, `AWS_REGIONS` and `AWS_MAX_RUNNING`
unset until production AWS computers have their own reviewed app-caller role;
the staging app-caller trusts only `ezil:env=billing-staging` principals. The
production one is the `prd` namespace's
`arn:aws:iam::452630323510:role/ezil/prd/ezil-prd-app-caller` (trust: exactly
this host's instance role with `ezil:env=production`), the only non-empty
`AppCallerRoleArn` the production host template accepts; see
`deploy/aws/mum/README.md` "Production namespace prd".

Rollback is `install PREVIOUS_TAG` with `OS_ENV=production`; keep its three
`artifacts/production/` files and S3 objects. Production teardown mirrors staging
with `ezil-os-production-*` units and `/opt/ezil-os-production/compose.env`.
