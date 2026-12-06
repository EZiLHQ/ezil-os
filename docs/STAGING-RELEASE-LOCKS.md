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
GetItem/PutItem/DeleteItem on the `shared-staging` row.

## Resources

A release takes every resource it mutates in **one** acquire (all or nothing).

| Name | Covers |
| --- | --- |
| `chat-app-host` | EZiL Chat staging app host and its release inputs (release env, staging secrets, artifacts) |
| `connect-worker` | Cloudflare Worker `ezil-mcp-staging` (EZiL Connect staging), its secrets and bindings |
| `os-worker` | Cloudflare Worker `ezil-os-worker-staging` and its container application |
| `os-vercel-preview` | Vercel staging alias `ezil-os-staging.vercel.app` |
| `os-aws-app-host` | OS AWS staging app host that `deploy/aws/os-staging` delivers to over SSM |

A new resource is a reviewed one-line change to `RESOURCES`.

## Row shape

While resource holds exist, the row belongs to the reserved owner
`staging-resource-holds` (the umbrella):

```json
{"scope": "shared-staging", "owner": "staging-resource-holds", "rev": "<random>",
 "mode": "shared|retired|draining", "expires_at": 4102444800,
 "holds": {"os-worker": {"owner": "os-123-1", "generation": "<16 hex>", "expires_at": 1765000000}}}
```

- Every resource write is a conditional PutItem on the exact `rev` it read, or on
  `attribute_not_exists(scope)` for an absent row. A lost race re-reads.
- `expires_at` is `4102444800` (2100-01-01) while any hold is live or
  expired-unreleased, and in the `retired` and `draining` modes. The original CLI's
  condition `attribute_not_exists OR expires_at < now OR owner = :owner` therefore
  fails. Old callers wait or fail; they never override.
- `expires_at` is `0` when every hold is released. The next original lease then
  takes the row as before, which wipes the holds and their generations.
- Never use `staging-resource-holds` as an owner. The CLI rejects it.

## Commands

| Command | Exit 0 when | Notes |
| --- | --- | --- |
| `acquire --resource N… --owner O [--ttl S≤3600] [--wait S≤3600]` | all N were free, no original lease row exists, not draining, O holds nothing | prints `generation <token>`; one TTL, **no renewal** |
| `assert --resource N… --owner O --generation T [--min-remaining S]` | O and T hold every N live for more than S seconds (default 120) | run before every provider operation, with S ≥ that operation's timeout |
| `release --resource N… --owner O --generation T` | O and T hold every N **live** | frees N at once; keeps T for `fence` |
| `fence --resource N --generation T` | N was released cleanly by T and nobody acquired or reconciled it since | for read-only acceptance after release |
| `reconcile --resource N… --generation T` | every N is an **expired, unreleased** hold of T | operator only, after provider-terminal proof; assigns a new generation |
| `reconcile-legacy --owner O --expires-at E` | the row is exactly an original lease of O expiring at E, already expired | operator only, after provider-terminal proof; deletes that row |
| `status` | read succeeded | JSON: `owner`, `expires_at`, `mode`, `holds` |
| `cutover` / `rollback` / `restore` | see Modes | global; reject `--resource` |

Exit codes: `2` means the lock state refused the request. `1` means AWS or a read
failed. Argument errors exit `2` before any write. Any flag that a command would
ignore is rejected. Original commands still accept exactly the flags they always
took.

The generation token, not the owner label, authorizes `assert` and `release`. A
new run that reuses a label cannot release or assert an older run's hold, and an
older process cannot act on the new hold. Pass the token between steps as a job
output, for example from the `generation <token>` line.

## Fail-closed expiry and reconciliation

SSM commands, Worker deployments and container rollouts can outlive the job that
started them. Expiry therefore never frees anything by itself:

- An **expired resource hold** keeps its resource fenced. Its owner can no longer
  assert or release it, nobody can acquire it, and original callers stay out.
  Other resources are unaffected.
- An **expired original lease** row blocks every resource acquisition and cutover
  until its owner releases it or an operator runs `reconcile-legacy`. Old callers
  keep their own rule and may still take an expired original lease, as before.

Reconcile only after proving that the dead run's provider operations are
terminal, and record the evidence in the release receipt:

1. Note the hold's owner, generation and expiry from `status`. For an original
   lease, note its owner and `expires_at`.
2. SSM: every command that run sent to the host is in a terminal state
   (`Success`, `Failed`, `Cancelled`, `TimedOut`). Check with `get-command-invocation`,
   or with `list-commands --instance-id` and no `Pending`/`InProgress` entries.
3. Cloudflare: the Worker's latest deployment is a single version at 100%, and the
   container application shows no rollout in progress.
4. Vercel: the alias points at a READY deployment, and no build for it is running.
5. Then run `reconcile --resource N --generation T` (or `reconcile-legacy --owner O
   --expires-at E`). A reconcile assigns a new generation, so a `fence` taken
   before the unknown outcome fails, and acceptance has to be rerun.

## Publisher pattern

1. `acquire` every resource the release mutates, with a TTL that covers the mutation
   plus its provider wait. Do not cover acceptance in it. Keep the token.
2. Before each provider operation, `assert --min-remaining <operation timeout + margin>`.
3. Mutate, then wait until every provider operation is terminal. If the outcome is
   uncertain (cancelled job, lost SSM response), **do not release**. The hold
   expires and fails closed until it is reconciled.
4. Verify the deployed identity: Worker version and script hash, container image,
   alias target, host release manifest.
5. `release` with the token. Other releases of that resource may now start.
6. Run read-only boot and browser acceptance unlocked. For each resource the
   acceptance depends on but did not deploy, read its generation with `status` and
   require it to be free (`fence` passes).
7. At the end of acceptance, `fence` every resource from steps 5 and 6. Then
   re-verify the identities from step 4. If either fails, the evidence is stale:
   fail and rerun. Never extend a hold to cover acceptance.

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
Parallelism exists only between resource holders. Until every caller has
adopted resource holds, any original lease still blocks every resource. That is
safe, but it isn't fast.

## Modes

- **cutover**: allowed only when the row is absent or already the umbrella, never
  over an original lease, live or expired. Original leases then fail closed
  permanently, while resource holds work in parallel. Run it only after every
  caller has adopted resource holds (see prerequisites).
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
acquisitions: `preview.yml` waits up to 1200 s, and `staging-delivery.yml` (`--wait 0`)
fails. Run it in a quiet window. `L` below is
`python3 -I .github/scripts/staging-lock.py` from a checkout of this change, and
`C` is a unique id such as `canary-<utc-timestamp>`.

1. `L status` must print `{"expires_at": null, "holds": {}, "mode": "shared", "owner": null}`. Otherwise stop.
2. `L acquire --resource os-vercel-preview --owner C-a --ttl 300 --wait 0`: 0, record token `Ta`.
3. `L acquire --resource connect-worker --owner C-b --ttl 300 --wait 0`: 0, record `Tb` (parallel holds).
4. `L acquire --resource os-vercel-preview --owner C-c --ttl 300 --wait 0`: 2 (same resource).
5. `L acquire --owner C-legacy --ttl 60 --wait 0`: 2 (original lease refused, no write).
6. `L assert --resource os-vercel-preview --owner C-a --generation Ta --min-remaining 60`: 0. The same with `--generation Tb`: 2.
7. `L release --resource os-vercel-preview --owner C-a --generation Ta`: 0. Do the same for `connect-worker` with `C-b`/`Tb`: 0.
8. `L fence --resource os-vercel-preview --generation Ta`: 0. `L status` shows `expires_at` 0 and both holds free.
9. Return the row to absent: `L acquire --owner C-legacy --ttl 60 --wait 0` (0), then `L release --owner C-legacy` (0). Then `L status` shows `owner` null.

If the canary stops after step 2 or 3, the holds expire after 300 s and stay
fenced. With no provider operations involved, they are terminal by construction,
so run `L reconcile --resource <name> --generation <token>` for each hold (tokens
are in `status`), then step 9.

## Evidence

- **Offline:** `python3 -B .github/scripts/staging-lock.test.py` passed 25 of 25 at
  the start of the lane, and again independently. The suite covers original and
  resource contention, independent and all-or-nothing scopes, wrong and stale
  owner and generation, no renewal, fail-closed expiry with `reconcile` and
  `reconcile-legacy`, fence, cutover, drain rollback and restore, and
  compare-and-set races.
- **Staging lock-only pilot, 2026-12-06:** run by an operator with helper SHA-256
  `ecb9f973e4b1a998caddbab29cff032e71251e00c953fdd4102aa19041c6d5ef`.
  - **Accepted:** `chat-app-host` and `connect-worker` were held at the same time.
  - **Refused:** the same resource, a same-owner renewal, a stale generation, and
    an original `shared-staging` acquire while the holds were active.
  - **Released:** after clean releases, the original CLI reacquired at once and
    then released its probe.
  - **Left behind:** no test hold. No provider operation ran and no cutover
    happened.

## Cutover prerequisites

Cutover and parallel releases need these steps, each in its own reviewed lane:

- **Adopt resource holds in each publisher.** This covers the OS `preview.yml`
  staging job (resources `os-worker` and `os-vercel-preview`, with acceptance
  moved after release plus `fence`) and its pinned checkers,
  `.github/scripts/check-os-workflows.py` (lease block near line 292) and
  `e2e/cloud-ci.test.mjs` (near line 947).
- **OS AWS staging delivery.** `staging-delivery.yml` and
  `deploy/aws/os-staging/staging_delivery.py` `assert_lease` read the
  `shared-staging` owner directly. Delivery must switch to `os-aws-app-host`, and
  `assert_lease` must read the hold and its generation.
- **Other publishers and copies.** The Chat and Connect release runners, any
  vendored copies of this script in other repositories, and operator runbooks that
  call original `shared-staging` commands. The inventory lives in a separate lane.
- **Run `cutover` last.** Only after `status` shows no original lease and every
  caller above has switched. Until then, the original callers keep working
  unchanged and simply exclude resource holders.
