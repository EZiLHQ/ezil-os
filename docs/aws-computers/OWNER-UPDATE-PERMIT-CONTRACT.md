# Staging owner update permit (contract)

Code: `app/src/server/lib/compute/aws-owner-update-permit.ts`. Renderer: `deploy/aws/os-staging/render-env.py`
(`EZIL_AWS_OWNER_UPDATE_PERMIT`, staging only).

While the staging AWS pause (`EZIL_AWS_KILL_SWITCH`) is on, one owner's own first-party Settings Update or Code open
may run the ordinary automatic image update (the `automaticJobId` job, the existing snapshot → replace-onto-the-same-
volume pipeline) for one computer, from one source allocation and lower, to one target release. Nothing else changes:
no retained pin, no `allowRetainedTarget`, no operator signature, and no global unpause.

## Shape

Strict JSON, at most 1024 bytes, exactly these members:

| member | value |
| --- | --- |
| `schemaVersion` | `1` |
| `computerId`, `ownerUserId` | the placement's lowercase UUIDs |
| `sourceGeneration`, `sourceLeaseEpoch`, `sourceFenceToken` | the STOPPED placement's current allocation (fresh read-only read) |
| `sourceLowerDigest` | the placement's recorded lower (the predecessor release) |
| `targetManifestSha256` | `rebaseManifestSha256(rebaseReleaseCandidates(<live EZIL_AWS_LIFECYCLE_DEPLOYMENTS[region]>, sourceLowerDigest).target)` |
| `expiresAt` | `YYYY-MM-DDTHH:MM:SS.mmmZ`, later than now and at most six hours ahead |

It is read only on the staging enroll URL, with admission enabled, the kill switch on, `EZIL_AWS_AUTO_REBASE=1` and the
computer in `EZIL_AWS_AUTO_REBASE_COMPUTER_IDS`.

## Where it is judged

1. Rollout: `paused` becomes `offered` only for the permit's owner and computer, on a first-party request (cookie
   session, no delegation or Authorization header, same-origin; a POST also needs the staging OS origin).
2. Settings preflight: `available` only for the exact STOPPED placement the permit binds (never a Stop advised).
3. Reservation, launch admission and each first StartExecution: the permit must bind the automatic job (owner,
   computer, allocation, lower, target manifest, live registry target and deployment) on a wall clock read under the
   admission lock. Launch admission removes only the `kill_switch` reason; a launch dispatch also keeps the two-minute
   enrollment runway.

Settings' join (second click, update watch) is bound to the job it read (`expectedJobId`) with `allowStart: false`: it
never reserves, and never advances a job that replaced the one it read.

The permit is one-shot: a finished update moves the generation and lease epoch, so it no longer binds anything.

## Expiry and same-job reauthorization

If the window closes before the first launch, nothing is lost: the job stays at `snapshot_ready` (or the preparation
stays undispatched) with its verified snapshot and the untouched source volume, no instance is started, and the owner
sees `operator_required`. Already started executions and verification are never judged by the permit.

To let that same job continue, the operator stages a fresh permit with the **same** `computerId`, `ownerUserId`,
source allocation, `sourceLowerDigest` and `targetManifestSha256` (the job pins them; the placement keeps the source
allocation until launch), and a new `expiresAt` leaving enough runway for the launch (at least 15 minutes is
practical; never more than six hours ahead). The next first-party Settings join or Code open then resumes the same
deterministic job. There is no other bypass: a permit with any other value refuses, and nothing here reaches a
different computer, owner, source or target.

## Rollback

Remove `EZIL_AWS_OWNER_UPDATE_PERMIT` from the staging secret: the code is then inert and the pause applies as before.
Remove it before installing a renderer tag that predates the key (that renderer refuses it as unknown).
