# Staging release locks

`.github/scripts/staging-lock.py` serializes staging releases across repositories
with DynamoDB conditional writes (table `ezil-ci-staging`, us-east-1). It has two
lock kinds, and both live in the **same existing row**, `scope = shared-staging`:

- **Original leases** (`--scope shared-staging|shared-production`) reserve the
  whole environment. Their commands, flags, defaults and conditions are unchanged.
  Production (`shared-production`) is a different row and is not touched.
- **Resource holds** (`--resource NAME`) reserve only what a release mutates, so
  Chat, Connect and OS releases no longer block each other.

No new key, table, IAM action or LeadingKeys value is needed. The lease role keeps
GetItem/PutItem/DeleteItem on the `shared-staging` row. The current callers are
listed in `docs/staging-lock/LEGACY-CALLER-INVENTORY.md`.

## Resources

A release takes every resource it mutates in **one** acquire (all or nothing).

| Name | Covers | Writers after adoption |
| --- | --- | --- |
| `chat-app-host` | EZiL Chat staging app host stack, its image archive release files, staging image tags and staging secrets | Chat `infra/deploy.sh` through the scoped publisher |
| `connect-worker` | Cloudflare Worker `ezil-mcp-staging` (`connect-staging.ezil.work`), its staging KV and secrets | Connect staging `wrangler deploy` wrapper |
| `os-worker` | Cloudflare Worker `ezil-os-worker-staging` and its container application | OS `preview.yml` staging job |
| `os-vercel-preview` | Vercel alias `ezil-os-staging.vercel.app` | OS `preview.yml` staging job |
| `os-e2e-computer` | The hosted computer `live-check` starts and stops (`EZIL_E2E_COMPUTER_ID`) | OS `live-check`, the only acceptance step that mutates |
| `os-aws-app-host` | The `os-staging.ezil.work` app host and its `os-staging/images/` release prefix | `staging-delivery.yml` (dormant), the `deploy/aws/os-staging` operator scripts and runbooks |
| `gateway-worker` | Cloudflare Worker `ezil-ai-gateway-staging` (`ai-staging.ezil.work`) | Gateway `ci.yml` staging job |
| `works-preview` | Vercel aliases `works-preview.ezil.work` and `works-api-preview.ezil.work` | Works `works.yml` deploy job |

Adding a resource is a reviewed one-line change to `RESOURCES`. Cross-resource
*read* dependencies, such as Chat calling the Gateway, Connect and OS, are not
locked. Acceptance binds them through identity readback before and after.

## Row shape

While resource holds exist, the row belongs to a reserved umbrella owner: the
string `staging-resource-holds:` followed by `reserved-` repeated 20 times. That is
203 characters, so no version of this CLI accepts it as an owner, including the
older OS, Works and Gateway copies (they all refuse owners over 200 characters).

```json
{"scope": "shared-staging", "owner": "<umbrella>", "rev": "<random>",
 "mode": "shared|retired|draining", "expires_at": 4102444800,
 "holds": {"os-worker": {"owner": "os-123-1", "generation": "<16 hex>", "expires_at": 1765000000}}}
```

- Every resource write is a conditional PutItem on the exact `rev` it read, or on
  `attribute_not_exists(scope)` for an absent row. A lost race re-reads and
  retries. After a conflict, if the row already shows the writer's own change
  (its fresh token or target state), that counts as success: an AWS CLI retry
  of a PutItem that had already committed reports a conflict.
- `expires_at` is `4102444800` (2100-01-01) while any hold is live or
  expired-unreleased, and in the `retired` and `draining` modes. The original CLI's
  condition `attribute_not_exists OR expires_at < now OR owner = :owner` therefore
  fails. Old callers wait or fail; they never override.
- `expires_at` is `0` when every hold is released. The next original lease then
  takes the row as before, which wipes the holds and their generations (see
  Coexistence).

## Commands

| Command | Exit 0 when | Notes |
| --- | --- | --- |
| `acquire --resource N… --owner O [--ttl S≤3600] [--wait S≤3600]` | all N were free, no original lease row exists, not draining, O holds nothing | prints `generation <token>`; one TTL, **no renewal** |
| `assert --resource N… --owner O --generation T [--min-remaining S]` | O and T hold every N live for more than S seconds (default 120) | run before every provider operation, with S ≥ that operation's timeout |
| `release --resource N… --owner O --generation T` | O and T hold every N **live** | frees N at once; keeps T for `fence`; a repeat exits 2 without writing |
| `fence --resource N --generation T` | N was released cleanly by T and nobody acquired or reconciled it since | for read-only acceptance after release |
| `reconcile --resource N… --generation T` | every N is an unreleased hold of T that expired at least 300 s ago | operator only, after provider-terminal proof; assigns a new generation |
| `reconcile-legacy --owner O --expires-at E` | the row is exactly an original lease of O that expired at E, at least 300 s ago | operator only, after provider-terminal proof; deletes that row |
| `status` | read succeeded | JSON: `owner`, `expires_at`, `mode`, `holds` |
| `cutover` / `rollback` / `restore` | see Modes | global; reject `--resource` |

Exit codes: `2` means the lock state refused the request. `1` means AWS or a read
failed. Argument errors exit `2` before any write. Any flag that a command would
ignore is rejected. Original commands still accept exactly the flags they always
took, plus `--min-remaining` on `assert`.

The generation token, not the owner label, authorizes `assert` and `release`. A
new run that reuses a label cannot release or assert an older run's hold, and an
older process cannot act on the new hold. Pass the token between steps as a job
output, for example from the `generation <token>` line. Owners must be unique per
run, for example `<repo>-<run_id>-<attempt>`.

## Fail-closed expiry and reconciliation

SSM commands, Worker deployments, Vercel aliases and container rollouts can
outlive the job that started them. Expiry therefore never frees anything by
itself:

- An **expired resource hold** keeps its resource fenced. Its owner can no longer
  assert or release it, nobody can acquire it, and original callers stay out.
  Other resources are unaffected.
- An **expired original lease** row blocks every resource acquisition and cutover
  until its owner releases it or an operator runs `reconcile-legacy`. Old callers
  keep their own rule and may still take an expired original lease, as before.

`reconcile` and `reconcile-legacy` work only 300 s after expiry, so a runner whose
clock is fast cannot cut a live hold short. Reconcile only after proving that
the dead run's provider operations are terminal, and record the evidence in the
release receipt:

1. Note the hold's owner, generation and expiry from `status`. For an original
   lease, note its owner and `expires_at`.
2. SSM: every command that run sent to the host is in a terminal state
   (`Success`, `Failed`, `Cancelled`, `TimedOut`). Check with
   `get-command-invocation`, or with `list-commands --instance-id` and no
   `Pending`/`InProgress` entries. Chat's `deploy.sh` stops polling after 960 s
   and prints "ended with status unknown". That case needs this check.
3. Cloudflare: the Worker's latest deployment is a single version at 100%, and the
   container application shows no rollout in progress.
4. Vercel: the alias points at a READY deployment, and no build for it is running.
5. Then run `reconcile --resource N --generation T` (or `reconcile-legacy --owner O
   --expires-at E`). A reconcile assigns a new generation, so a `fence` taken
   before the unknown outcome fails, and acceptance has to be rerun.

## Publisher pattern

| Phase | Hold the resource? |
| --- | --- |
| Pre-deploy snapshot (the rollback target) | Yes |
| Provider mutation (Worker upload, Vercel deploy and alias, SSM SendCommand, container rollout) | Yes, with `assert --min-remaining` before each step |
| Identity readback that binds the deployed version to this run | Yes. Release only after it matches. |
| Rollback after a failed check | Yes, under the same hold. Never re-acquire for a rollback. |
| Read-only HTTP or browser acceptance | No. Release first. |
| Acceptance that mutates shared state (OS `live-check` starting and stopping a computer) | Only the narrow key it mutates (`os-e2e-computer`) |

1. `acquire` every resource the release mutates, with a TTL that covers the mutation
   plus its provider wait. Do not cover acceptance in it. Keep the token.
2. Mutate, then wait until every provider operation is terminal. If the outcome is
   uncertain (cancelled job, lost SSM response), **do not release**. The hold
   expires and fails closed until it is reconciled.
3. Verify the deployed identity, then `release` with the token.
4. Run acceptance unlocked. At the start and the end, read each peer's served
   identity, and `fence` the released resources. If any of these differs, or a
   fence fails, the evidence is stale: fail and rerun.

## Coexistence with original callers

| Row before | Original acquire | Resource acquire |
| --- | --- | --- |
| absent | takes it | takes it |
| live original lease | waits (unchanged) | waits |
| expired original lease | takes it (unchanged) | refused until release or `reconcile-legacy` |
| umbrella, all holds free (`expires_at 0`) | takes it, wiping holds | takes it |
| umbrella, any hold live or expired | refused (`expires_at` 2100) | per resource |
| umbrella, `retired` or `draining` | refused | allowed when `retired`, refused when `draining` |

Holders of the original lease and resource holders never run in parallel.
Parallelism exists only between resource holders. Until OS (`preview.yml`), Works
(`works.yml` and the manual reservation) and Gateway (`ci.yml`) stop taking the
original lease, two things follow:

- Every Chat and Connect publish waits behind any original holder.
- An original acquire on an idle umbrella wipes the released generations, so a
  later `fence` fails closed. That is safe, but it causes spurious acceptance
  failures, and those runs need a rerun.

## Modes

- **cutover**: allowed only when the row is absent or already the umbrella, never
  over an original lease, live or expired. Original leases then fail closed
  permanently, while resource holds work in parallel. During a `rollback` drain,
  cutover cancels the drain. Run it only after every caller has adopted resource
  holds (see prerequisites).
- **rollback**: enters `draining`. No new resource acquisitions are allowed.
  Existing holders can still assert and release, and expired holds can be
  reconciled. Original callers stay fenced.
- **restore**: allowed only from `draining`, with no live or expired holds (release
  or reconcile them first). It sets `mode=shared` and `expires_at=0`, after which
  original callers acquire as before.

Code rollback: restoring the previous script is safe only while `status` shows no
holds (row absent, an original lease, or umbrella `expires_at` 0). The old script
cannot release resource holds.

## Lock-only canary

Run this with operator credentials only. It makes no provider calls, and it starts
only from a genuinely free row. For up to its TTL it blocks original `shared-staging`
acquisitions: `preview.yml`, `works.yml` and Gateway `ci.yml` wait up to 1200 s,
while `staging-delivery.yml` and the Works manual reservation (`--wait 0`) fail.
Run it in a quiet window. `L` below is
`python3 -I .github/scripts/staging-lock.py` from a checkout of this change, and
`C` is a unique id such as `canary-<utc-timestamp>`.

1. `L status` must print `{"expires_at": null, "holds": {}, "mode": "shared", "owner": null}`. Otherwise stop.
2. `L acquire --resource chat-app-host --owner C-a --ttl 300 --wait 0`: 0, record token `Ta`.
3. `L acquire --resource connect-worker --owner C-b --ttl 300 --wait 0`: 0, record `Tb` (parallel holds).
4. `L acquire --resource chat-app-host --owner C-c --ttl 300 --wait 0`: 2 (same resource). Repeat step 2's command: 2 (no renewal).
5. `L acquire --owner C-legacy --ttl 60 --wait 0`: 2 (original lease refused, no write).
6. `L assert --resource chat-app-host --owner C-a --generation Ta --min-remaining 60`: 0. The same with `--generation Tb`: 2.
7. `L release --resource chat-app-host --owner C-a --generation Ta`: 0. Do the same for `connect-worker` with `C-b`/`Tb`: 0.
8. `L fence --resource chat-app-host --generation Ta`: 0. `L status` shows `expires_at` 0 and both holds free.
9. Return the row to absent: `L acquire --owner C-legacy --ttl 60 --wait 0` (0), then `L release --owner C-legacy` (0). Then `L status` shows `owner` null.

If the canary stops after step 2 or 3, the holds expire after 300 s and stay
fenced. With no provider operations involved, they are terminal by construction.
From 300 s after expiry, run `L reconcile --resource <name> --generation <token>`
for each hold (tokens are in `status`), then step 9.

## Evidence

- **Offline:** `python3 -B .github/scripts/staging-lock.test.py` passes 31 tests,
  stdlib only. The fake AWS CLI evaluates the condition expressions, rejects
  unused expression names and can simulate a lost write response.
  - The suite covers original and resource contention, independent and
    all-or-nothing scopes, wrong and stale owner and generation, no renewal,
    fail-closed expiry with the reconcile grace and its boundary,
    `reconcile-legacy`, fence, cutover, drain rollback and restore,
    compare-and-set races, lost responses, and an old-CLI waiter right after a
    committed release.
  - An independent review mutated each guard in two rounds. The first round
    found three defects. These are fixed and tested here: an old copy could claim
    the umbrella label, a retried write could strand its hold, and clock skew
    could shorten reconcile. The second round killed 51 of 54 mutants. Of the
    three survivors, one is equivalent and one is now pinned by the boundary
    test.
  - Compared with the base across 154 old-style commands, the only behaviour
    change is that `assert --min-remaining` is now accepted.
- **Emulator:** the real AWS CLI 2.37.5 ran against a local moto 5.2.6 DynamoDB,
  with no route to AWS, using helper `74bbf59d` and the original 98f5b90d CLI.
  - 34 scenario steps matched: parallel holds, old-CLI exclusion and reacquire,
    tokens, expired-hold and expired-lease reconcile, and modes.
  - A second pass forced server-side rejections: a stale `rev`, a write to an
    existing row, real lost races, and `reconcile-legacy` on a live lease.
  - moto may be more lenient than DynamoDB. IAM was not exercised.
- **Staging lock-only pilot, 2026-12-06:** run by an operator with helper SHA-256
  `ecb9f973e4b1a998caddbab29cff032e71251e00c953fdd4102aa19041c6d5ef` (commit
  `74bbf59d`).
  - **Accepted:** `chat-app-host` and `connect-worker` were held at the same time.
  - **Refused:** the same resource, a same-owner renewal, a stale generation, and
    an original `shared-staging` acquire while the holds were active.
  - **Released:** after clean releases, the original CLI reacquired at once and
    then released its probe.
  - **Left behind:** no test hold. No provider operation ran and no cutover
    happened.
  - **Not covered:** the later review fixes. These are the longer umbrella label,
    read-back after a conflict, the reconcile grace, and the extra resources. A
    re-run of the canary above covers them.

## Cutover prerequisites

The caller list and citations are in `docs/staging-lock/LEGACY-CALLER-INVENTORY.md`.
Each step below is its own reviewed lane. Nothing here changes IAM LeadingKeys.

1. **Read-only checks on the table and roles.**
   - `describe-time-to-live` on `ezil-ci-staging` must show that TTL is not enabled
     on `expires_at`. If it were, AWS would delete expired original leases by
     itself, which defeats fail-closed `reconcile-legacy`.
   - The lease role's policy must allow writing the `rev`, `mode` and `holds`
     attributes: no `dynamodb:Attributes` restriction.
2. **One helper.** Works `infra/aws-runner/staging-lock.py` and Gateway
   `.github/scripts/staging-lock.py` are older copies, each with a 7200 s cap.
   Replace them with this helper (or vendor it byte for byte), with their tests.
3. **Unlocked writers first.**
   - Chat: `infra/deploy.sh` goes through the scoped publisher (draft on the Chat
     branch `chat/scoped-staging-publisher-20261206`).
   - Connect: staging gets a scripted `wrangler deploy --env staging` wrapper with
     the same shape.
   - OS: the `deploy/aws/os-staging` operator scripts take `os-aws-app-host`.
   - All three take no original lease. Any unlocked `deploy.sh` or bare
     `wrangler deploy` is a collider.
4. **Publishers adopt resource holds,** with their pinned contract tests updated
   in the same diff (inventory section E):
   - OS `preview.yml`: `os-worker` and `os-vercel-preview` through identity
     readback, then `os-e2e-computer` across `live-check`. Update
     `check-os-workflows.py`, `e2e/cloud-ci.test.mjs` and the workflow TTL pin in
     `staging-lock.test.py`.
   - Works `works.yml`: `works-preview`.
   - Gateway `ci.yml`: `gateway-worker`.
   - OS `staging-delivery.yml` and `staging_delivery.py` `assert_lease`, which pins
     the key and owner: switch to `os-aws-app-host` before that path is ever
     enabled.
5. **Runbooks.** The OS runbooks that tell an operator to take the shared staging
   lease move to resource holds. These are
   `FREE-STARTER-RECEIPT-REPAIR.md`, `STAGING-APP-ONLY-RELEASE-CONTRACT.md`,
   `STAGING-APP-ONLY-RELEASE-PLAN.md` and `NULL-LOWER-ATTESTATION-RUNBOOK.md`.
6. **Owner decisions** (open):
   - Does the Works manual reservation stay a global freeze, by acquiring every
     resource, or become per-resource?
   - Do Chat and Connect take the lock with the operator profile, or with a
     narrow lease role?
7. **Cutover last.** Run `cutover` only once `status` shows no original lease and
   every caller above has switched. Until then, the original callers keep working
   unchanged and simply exclude resource holders.
