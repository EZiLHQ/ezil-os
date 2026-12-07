# Retained hop under the staging pause

Staging only (`EZIL_AWS_ENROLL_URL` is the os-staging enroll URL). This contract covers the signed operator route,
`/api/internal/computers/image-rebase`, which uses the existing HMAC workflow signature and `allowRetainedTarget`. It
moves ONE named STOPPED computer through an exact same-data release lineage, one hop per approval, while the global AWS
pause (`EZIL_AWS_KILL_SWITCH`) stays on for everyone else. It adds no route, request field, job column or migration.

## Approval (`EZIL_AWS_RETAINED_REBASE_APPROVAL`)

Strict JSON, `schemaVersion: 1`, at most 4096 bytes. The renderer forwards the value verbatim on staging only, and
production refuses the key.

| Field | Meaning |
|---|---|
| `computerId`, `ownerUserId` | The one computer and its owner (lowercase UUIDs). |
| `sourceGeneration`, `sourceLeaseEpoch`, `sourceFenceToken`, `sourceLowerDigest` | The STOPPED source allocation and recorded lower of this hop. |
| `activeManifestSha256` | `rebaseManifestSha256` of the registry's active target record. |
| `retainedManifestSha256` | This hop's target record. Equal to the active one only for the final hop. |
| `interveningManifestSha256` | Optional first record between the retained and the active record. |
| `secondInterveningManifestSha256` | Optional, never alone: the second record after `interveningManifestSha256`. |
| `pausedLaunchExpiresAt` | Optional `YYYY-MM-DDTHH:MM:SS.mmmZ`. Only with it can this hop's launch pass the pause. |

Rules for the chain, re-proved against the live registry each time it is read:

- The chain is `retained -> [intervening -> [second intervening]] -> active`. Each record's previous lower ref is its
  predecessor's lower ref, and every record has the same account, region, namespace and launch template as active.
  `retained.previousLowerImageDigest` must equal the source lower.
- Final hop: `retainedManifestSha256 == activeManifestSha256`, with no intervening record. The chain is `[active]`,
  whose previous lower must be the source lower.
- An already-current computer (its lower is already the active lower) is refused as `unsupported_predecessor`. That
  case belongs to the separate retained-boot allowance, which this contract leaves unchanged.

Each hop needs its own value. A launch mints a new generation, epoch and fence, so an approval never carries over to
the next hop. The retained job id stays `retainedRebaseJobId(source allocation, retained sha)`.

Example lineage, from source .63 to active .72 through registry records .66, .70 and .71:

| Hop | retained | intervening | second intervening |
|---|---|---|---|
| 1 | .66 | .70 | .71 |
| 2 | .70 | .71 | none |
| 3 | .71 | none | none |
| 4 | .72 (= active) | none | none |

## Requests, unchanged

- `plan`/`prepare`: `retainedTargetManifestSha256` (this hop's retained sha) plus `sourceRetirementExecutionArn`.
- `launch`/`verify`: `jobId` only.

A retained source must have retirement proof: a released pool host, a retired regular host (R2, unique lower) or a
released dedicated host (shared lower). Before hops 2 and later, stop the computer through the ordinary release and wait
until EC2 no longer lists the host.

## What passes the pause, and when

- **Admission (`admitLaunch`).** The signed route's launch of a retained-classified job is the only one marked
  `signedRetained`. Under the admission lock, after the placement and counter reads, the store reads a wall clock and
  requires all of the following:
  - the approval still names this STOPPED placement's source allocation and lower, and pins the job's own target;
  - `pausedLaunchExpiresAt` is later than that wall clock and at most 6 h ahead of it;
  - the registry still proves the chain to the job's target and to the preparation's deployment;
  - the launch work is the job's own (preparation id and digest, volume, instance type, `replace`).

  Only the `kill_switch` reason is then removed. Ownership, duplicates, max running, the one-AWS-computer rule, hour and
  egress caps and region capacity still refuse. The business `now` taken before the lock wait is never used for the
  expiry.
- **First dispatch (`authority(..., dispatch)`).** Before any first launch StartExecution of a retained job while the
  pause is on, the same live window is re-checked on a wall clock read under the lock, against the job's own source
  allocation and lower. A retry of a persisted launch that was never dispatched therefore cannot outlive the signed
  window, even inside the 10-minute enrollment permit. The same wall clock read also requires the 2-minute enrollment
  runway that the orchestrator first checks on its earlier clock, before its provider lookups and the lock wait.
- **Already started.** A running execution's callbacks (the lifecycle-authority route, which never passes `dispatch`),
  `verify` and its observation stay unchanged after expiry, so a launched host can still finish and be reconciled.
- **Everything else stays paused.** That covers ordinary first-party opens, automatic updates on open (which never
  select or launch a retained job), non-retained operator jobs, rebind after a failed launch (`admitRebind`), production
  and every other computer.

Log lines: `{"event":"aws-retained-paused-launch","computer":<8 chars>,"outcome":"admitted|refused|not_held"}`.

## Failure handling

- **Undispatched launch refused at dispatch** (`authority_revoked`). The job stays `unconfirmed` with its launch
  document and verified snapshot. No instance was started and the source volume was not mutated. `recover` refuses it
  (`writer_not_fenced`: there is no execution to fence).
  - Do not rotate a new expiry to retry blindly. Stop and hand it to the release owner.
  - A deliberately re-signed window with the same source allocation can dispatch only while the enrollment permit
    still has more than 2 minutes left. After that, the launch fails as `enrollment_time_insufficient`, or as
    `authority_revoked` when only the under-lock wall clock finds the runway gone.
- **Launch failed after dispatch.** Recovery restore preserves data. Rebind stays refused while the pause is on, so the
  job waits in `restore_pending` until the pause lifts or the release owner decides. Packets stop on any terminal state
  other than `succeeded`.
- **Rollback.** Remove the key from the secret, or drop `pausedLaunchExpiresAt`. An older app build, which uses the
  strict schema without the new fields, refuses such an approval as `operator_required` (fail closed).
