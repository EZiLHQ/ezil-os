# Release registry at-rest encoding `release-registry/compact-1`

Status: source prototype, not deployed. No live registry migration is approved by this file.

## Why

The whole app `SecretString` is capped at 65,536 bytes. With live record widths, 48 legacy records
fill 65,480 bytes (`tests/rollout.py`, `tests/registry_fixture.py`); a 49th legacy record needs 66,713.
The legacy map is already stored as a native JSON object, so there is no string-escaping slack left.

## Shape

Only the app secret's `EZIL_AWS_LIFECYCLE_DEPLOYMENTS.<region>.releases` value may use this encoding.
Everything a reader sees outside the secret stays legacy: the rendered `app.env`, the running app,
lifecycle config files, plans, receipts and readbacks. `render-env.py` expands the envelope back to the
exact legacy list before it writes `app.env`, so the app source is unchanged apart from its capacity.

The envelope is a JSON object with exactly these keys, in this order:

| key | value |
| --- | --- |
| `codec` | the string `release-registry/compact-1` |
| `accountId` | 12 digits; every record's `accountId` |
| `region` | every record's `region`, `[a-z]{2}-[a-z]+-[0-9]` |
| `namespace` | every record's `namespace`, `[a-z][a-z0-9]{0,20}` |
| `launchTemplateId` | every record's `launchTemplateId`, `lt-[0-9a-f]{17}` |
| `repository` | the ECR repository URI shared by every `lowerImageRef`/`previousLowerImageRef`: `<accountId>.dkr.ecr.<region>.amazonaws.com/[a-z0-9][a-z0-9._/-]*`, exactly one `.amazonaws.com/` |
| `records` | non-empty array of record tuples, in the legacy list order |

Each record tuple is an array of exactly ten elements:

| # | value | legacy field(s) it reproduces |
| - | ----- | ----------------------------- |
| 0 | 17 lowercase hex | `amiId` = `ami-` + value |
| 1 | `(0\|[1-9][0-9]*)\.(0\|[1-9][0-9]*)\.(0\|[1-9][0-9]*)` | `recipeVersion` |
| 2 | 64 lowercase hex | `lowerImageDigest` = `sha256:` + value; `lowerImageRef` = repository + `@` + digest |
| 3 | 64 lowercase hex or `null` | `previousLowerImageDigest` and `previousLowerImageRef` (both `null`, or derived as in #2) |
| 4 | 40 lowercase hex | `agentCommit` |
| 5 | `[1-9][0-9]*` string | `stateMachineVersionArn` = `arn:aws:states:<region>:<accountId>:stateMachine:ezil-<namespace>-lifecycle:` + value |
| 6 | `[1-9][0-9]*` string or `null` | `preparationStateMachineVersionArn`, machine `rebase-preparation` |
| 7 | `[1-9][0-9]*` string or `null` | `recoveryStateMachineVersionArn`, machine `recovery` |
| 8 | `[1-9][0-9]{0,9}` string | `launchTemplateVersion` |
| 9 | `[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z` | `createdAt` |

A decoded record has `schemaVersion: 1` and the keys in `rebase-source-release.schema.json` property order:
`schemaVersion, accountId, region, namespace, amiId, recipeVersion, lowerImageDigest, lowerImageRef,
previousLowerImageDigest, previousLowerImageRef, agentCommit, stateMachineVersionArn,
preparationStateMachineVersionArn, recoveryStateMachineVersionArn, launchTemplateId, launchTemplateVersion,
createdAt`.

## Rules (both directions fail closed)

- **Lossless or refused.** The encoder refuses unless the compact-separator JSON of `decode(encode(list))`
  is byte-identical to that of the input list. Key order, extra or missing keys, `schemaVersion != 1`,
  a foreign account/region/namespace/launch template/repository, a reference or ARN that is not the
  derived value, and any non-ASCII value are therefore all refusals, never normalisations.
- **One canonical form.** The decoder refuses any envelope whose compact-separator JSON differs from
  `encode(decode(envelope))`: unknown or reordered keys, unknown codec, wrong tuple length, wrong types
  (numbers for versions), uppercase hex, kept prefixes and leading zeros are refused.
- **Representation only.** The codec does not replace registry validation. Callers still run the
  existing record, duplicate-pair, ordering and capacity validators on the decoded list.
- **Identity preserved.** Every per-record manifest hash, the ledger `registrySha256` (sorted keys) and the
  running-app `releasesSha256` (rendered key order) are computed over the decoded legacy list, so an
  encoding change alone changes none of them.
- **Old readers refuse.** A pre-codec renderer would render the envelope as-is; the rendered-env registry
  guard and every pre-codec app reader require a list and fail closed. No reader treats the envelope as
  an empty registry.

`fixtures/registry-codec-compact-1.json` is the shared golden fixture: `legacy` encodes to exactly
`compactJson`, `compact` decodes to exactly `legacyCompactJson`, and every `invalid` envelope is refused.

## Limits enforced before any write

| limit | where | value |
| --- | --- | --- |
| whole SecretString | `json-tool.py` writer, `registry_inspect.py` | 65,536 bytes (compact form at rest) |
| rendered `EZIL_AWS_LIFECYCLE_DEPLOYMENTS` value | writer projection, `render-env.py` | 65,504 bytes (Docker Compose 2.40.3 `format: raw` refuses an `app.env` line of 65,536 bytes or more) |
| records, staging (`mum`) | writer, app readers (52), install guard label | 52 |
| records, production (`prd`) | writer | 48, legacy only: every compact read, write, render and install refuses in production |

At live widths 49 records are a 19,069-byte compact secret and a 61,475-byte rendered value (synthetic calibrated
fixture; the publisher's live 48-record preflight measured 19,148 and 59,820). Rollback after 49 keeps the same
registry, so it has the same sizes give or take the tuple fields. The value bound is reached near 52 records.

## Writes

- Legacy writes are unchanged (VersionId check, put, readback).
- Every write that touches a compact registry is staging-only and goes through `secret_cas.py`:
  1. The candidate is created non-current, under the private label `EZIL-REGISTRY-CANDIDATE`, with a deterministic `ClientRequestToken`.
  2. It is read back.
  3. `UpdateSecretVersionStage` moves AWSCURRENT, with `RemoveFromVersionId` set to the exact prior version.
  4. The result is verified from provider state.
- Writes that use this path: the encoding change, `secret-update`, and promote and rollback.
- Only AWSCURRENT (and with it AWSPREVIOUS) and that private label on the protocol's own candidate ever move. A version that carries the label is refused before writing.

## Staging release order (live steps are the sole publisher's)

1. **Freeze.**
   - The integrated 1.0.71 source contains this change, and app and host agent come from that one commit (paired bake).
   - The publisher re-pins the successor staging SSM document (`deploy/aws/os-staging/pipeline.json`).
2. **apply-app on the unchanged legacy 48-record secret.**
   - Installs the compatible app: reader 52 plus the codec renderer.
   - Existing proofs: source reader capacity, host ABI, install guard (label 52), and running `/api/health` capacity readback.
   - The rendered `app.env` is byte-identical to the legacy render, so the readback `releasesSha256` is unchanged.
3. **Encoding change, legacy to compact, still 48 records.** Gate closed and no pending ledger operation. Run a dry run first, then add `--apply`:
   `json-tool.py secret-registry-encoding compact --running-app-sha <sha> --running-app-tag <tag> --evidence-dir <dir>`
   - A read-only probe binds `--running-app-sha` to the build actually running: served health, container, compose tag and image, gate, quiescence, reader capacity, and the INSTALLED runtime `render-env.py` hash against that commit's codec renderer.
   - The change is refused unless records, tuple, ledger `registrySha256` and app `releasesSha256` are identical before and after.
4. **promote-canary appends the 49th record.**
   - It keeps the compact form and writes through the conditional commit.
   - promote-app re-renders `app.env`, and the runtime capacity must be at least 49.

### Rollback A: before the append (48 records)

`json-tool.py secret-registry-encoding legacy --restore-exact <original VersionId>`

- Makes the exact original version current again: same VersionId, same bytes.
- Only allowed when AWSCURRENT is this protocol's compaction of exactly that version and its bytes equal the legacy form of the current secret.
- Anything else is refused, never substituted. After a later approved change, plain `legacy` writes a new legacy version that keeps that change.
- After that, the c47db3b5 reader is installable again (its own guard accepts label 48 over legacy 48).
- **Use c47's own installer.** Reinstall the c47db3b5 app only from a c47db3b5 checkout, so its own inline installer drives its own `render-env.py`: that checkout's `deploy/aws/os-staging/deploy.sh install <tag>`, or that checkout's app-swap/app-restore.
  - This release's installer, which `rebase_release` and `rebase_app_swap` embed from the operator checkout, calls the runtime renderer with `--output-dir`.
  - A c47-era `render-env.py` refuses that argument, so such an install stops at the pre-render, before load, extraction or any timer stop, and nothing live changes (`test_this_installer_refuses_a_c47_era_renderer_even_over_the_restored_legacy_secret`).
  - Rehearsal: the unmodified c47db3b5 `deploy/aws/os-staging` suite (149 tests) runs c47's installer end to end, and the c47 proof shows its guard accepting label 48 over the legacy 48 secret and its renderer writing the legacy map.
  - No OS-specific SSM document is created or needed.

### Rollback B: after the append (49 records)

`promote --rollback` restores the 1.0.70 host tuple. It keeps all 49 records, compact, and the compatible app.

The c47db3b5 app is never a rollback target after the append. It is refused by:
- the source capacity check (48 < 49);
- the install guard (label 48);
- its own guard, which refuses any compact secret;
- its renderer (raw envelope) followed by the rendered guard;
- all three of its app readers.

No record is trimmed, dropped or GC'd for a rollback.

## Independent readback

`<read-only SecretString> | python3 -I deploy/aws/mum/registry_inspect.py` prints only counts, sizes, digests and verdicts, and exits 1 on any failed invariant. An encoding change must leave these unchanged:
- `records`
- `expandedValueBytes`
- `appEnvLineBytes`
- `registrySha256` (sorted keys; the ledger)
- `releasesSha256` (rendered key order; the app probe)
- `recordDigestsSha256` (per-record canonical sha256, in order)
- `deployedTupleMatches` = 1

Append-only after the 49th record:
- The first 48 records' digest list is a prefix of the new one.
- `lastRecordSha256` is the candidate manifest's canonical sha256.

After any compact commit:
- AWSCURRENT is `candidate_token(AWSPREVIOUS, SecretString)` (`secret_cas.committed_by_protocol`).

## Known limits

- **Plain writers can still race.** A writer outside the protocol (console, another host, a script skipping the shared flock) can still overwrite a compact commit with a stale plain put.
  - The conditional commit only guarantees that our write never overwrites theirs.
  - Detection: `committed_by_protocol` becomes false and the ledger drift check refuses the next operation. Our version remains AWSPREVIOUS for recovery.
- **The publisher ports two operational tools:**
  - the gate helper/watchdog, which must be able to close the gate at compact 49 while treating `releases` as opaque JSON;
  - the Browser-keys undo/restore tool.
