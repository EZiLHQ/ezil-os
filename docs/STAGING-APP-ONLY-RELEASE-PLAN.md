# Staging app-only folder release: executable plan

**Status:** the operator code and fake-host tests are implemented on this branch. Nothing here has run against AWS, SSM, Docker or the staging host. The release scheduler is the only party that executes it, under its existing lease and gates. It needs independent exact-head review first. It changes only staging and never production.

## What exists, and what does not

| Item | State |
| --- | --- |
| `rebase-release.sh app-swap`, `app-swap-reconcile` and `app-archive-check` (`deploy/aws/mum/rebase_app_swap.py`) | Implemented. Tested with fakes only. |
| `app-swap` and `app-restore` ledger rows. Each pending row records the before and expected app SHA and **web image ID**, and changes nothing else. A restore must undo the latest completed swap. | Implemented. Tested with fakes only. |
| One-shot SSM transport. A failed or ended install journal is never re-armed or resent. | Implemented. Tested with fakes only. |
| Read-only host probe. It reports app SHA, kill switch, deployment, web image ID, the candidate tag's image, the `compose.env` tag and the image that tag resolves to now, the SHA served by `/api/health` through the host's Caddy (certificate verified), the six timers and their services, and whether `deploy.lock` is free. | Implemented. Fake-executed only. It has never run on the host. |
| Archive preflight. It checks the marker-pinned bytes and requires exactly one image, tagged only `ezil-os-staging:<tag>` (manifest, `repositories` and `index.json`), whose config digest equals the planned image ID. The tagged `index.json` descriptor, which `docker load` follows, must resolve through hash-checked blobs (directly, or through one nested index whose only non-attestation entry is the image manifest) to that same config. It applies `install_receipt.py`'s rules: revision label, `EZIL_GIT_SHA`, amd64 and linux. It records the public-configuration label as evidence. | Implemented. Tested on synthetic archives, not on a real `docker save` archive. |
| `deploy.sh install` and `install-verified` refuse when the ledger's latest row is pending. | Implemented. **This is cooperative only.** It applies only where the ledger file exists, which is the scheduler host. Callers that bypass this checkout's `deploy.sh` are not stopped by it. |
| Enforcement outside this tooling (IAM or SSM-document restrictions) | **Not provided by this change.** The protections are scheduler custody, the operator's in-flight SSM check and the host deploy-lock check. These are evidence, not enforcement. |
| Runtime archive check. `app-archive-check` requires the marker-pinned `<tag>.runtime.tar.gz` to contain exactly the installer's 15 members, byte-equal to `deploy/aws/os-staging/` at both `agentCommit` and the target commit. | Implemented. Tested with fakes only. |
| `app_only_offline.py` kernel | A superseded design model. It is not used by the operator. |

## Deviation from the contract: why the reviewed installer is used

The contract proposed a new web-only installer. This plan instead reuses `install-host.sh` through the same `rebase_app.body` wrapper that release32 `apply-app` used. The reviewer must explicitly accept or reject this.

The installer bytes differ from release-132:
- release-132 pinned installer SHA-256 `c0eacf8f…`, which is the 7fcc version.
- This head's installer is `51857b9e…`.
- The difference is 35 added lines, all gated on a third and fourth argument (`approved_source`) that `rebase_app.body` never passes.
- `test_generated_legacy_install_keeps_two_arguments_and_no_receipt` and `test_legacy_checksum_failure_stops_before_load_or_timer_changes` exercise that two-argument path.

Reasons:
- `git diff 7fcc76d4 320f938d -- deploy/ docker/ app/Dockerfile app/.dockerignore infra/ worker/` is empty. The runtime archive members (`compose.yaml`, `Caddyfile`, `render-env.py`, `cron/*`) are byte-identical, so the installer rewrites them with the same bytes.
- The operator also refuses any plan whose two apps differ from the baked agent commit outside `shell/**` and `app/public/os/bundle.min.js`.

The installer's remaining effects, and how each is checked:
- **Environment re-render.** It re-renders `app.env` and `cron.env` from the current secret. The operator pins the secret version across the operation.
- **Service restart.** It force-recreates `web` and `caddy`. Expect brief unavailability and dropped browser sessions. No user computer is restarted.
- **Timers.** It stops all six timer/service pairs and later runs `enable --now` on them. The probe requires all six timers to be `enabled` and `active` both before and after, and no timer service to be running when the operation is admitted.

## Consequences the scheduler must accept before running it

1. **Older tooling stops working on this ledger.** Once an `app-swap` row exists, any checkout of `rebase_release.py` older than this change refuses the whole ledger, and that is tested. It refuses on the row's shape (`invalid ledger entry` or `invalid pending snapshots`) before it even reaches the operation name. Every later ledger operation must run from this tooling version or newer: `ledger-reconcile`, `registry-gc`, `ledger-adopt-app` and any release32 phase.
2. **The release32 `rollback` path closes.** After any app row is written, `rebase-release.sh rollback` for the release32 plan refuses, because the latest entry belongs to another plan. Run the swap only after release32's recovery observation (r9) is final. Otherwise, accept that a tuple rollback would need a new plan.
3. **Fresh recovery evidence is needed.** A new app identity means the current fixed-window observation does not carry over. KS1 stays closed until the scheduler's own gates reopen it.

## Live prerequisites (none done by this lane)

| # | Prerequisite | Evidence required |
| --- | --- | --- |
| P1 | The tooling checkout on the scheduler host is this reviewed head. | `git rev-parse HEAD`; `sha256sum deploy/aws/os-staging/install-host.sh` equals the plan's `installerSha256`. |
| P2 | Candidate image `320f938d2c96`, built from `320f938d2c964f20a4e3a45847760b025c3d056f` with the three approved staging public values and uploaded with `--if-none-match`. | All four object version IDs and the image ID (config digest). Docker root and `TMPDIR` on a volume with enough free space. Immutable remote source custody for the candidate commit. |
| P3 | The 7fcc rollback archive at an exact S3 version, marker `20236fc8…`. | Its config-digest image ID, derived exactly as `install_receipt.py` does. It must equal the live web image ID read by the before-probe. If the before-probe reports a different `from` image ID, treat it as "this derivation does not hold on this host (for example a containerd image store)": stop, and do not edit the plan to match. |
| P3b | The live `compose.env` tag, which is the plan's `from.tag`. Expected `7fcc76d4efdb`, written by release32 `apply-app`. | The before-probe requires `OS_STAGING_TAG=<from.tag>` exactly. A mismatch refuses as `live app differs from the plan before-state` before anything changes. Confirm the value from the release32 apply-app receipt or tag; never edit the plan merely to make the probe pass. |
| P4 | Ledger tail: the latest entry is completed, carries a registry pin and records app `7fcc76d4`. | Re-read under the lock; `ledgerGeneration` in the plan = latest generation. |
| P5 | The single staging lease, held by the scheduler, with at least 30 minutes left (15-minute install timeout plus probes). | The scheduler's lease readback. |
| P6 | Release32's recovery observation is final. | The scheduler's gate record. |
| P7 | All six timers are enabled and active, no timer service is running, the host deploy lock is free, and no other SSM command is in flight. The check lists the account's `ExecutionStage=Executing` and `Status=Pending` commands without a node ID, which AWS forbids with `Pending`. Any that names this host, or that is addressed only by `Targets`, counts as in flight. | Enforced by the operator. A refusal before the pending row is written changes nothing; retry later. |
| P8 | Worker identity: the live OS staging Worker version and bridge digest. | An authenticated read-only deployment listing, or an already running signed-in workbench. This blocks product acceptance claims, not technical ledger completion. The expected folder bridge script SHA-256 is `2e8cd726…ebee78`. |
| P9 | Residual risk: this change adds no IAM or SSM-document enforcement. | The release owner confirms the access posture through the private release record and keeps the operation inside scheduler custody. A fixed-document restriction (`delivery_permissions.py` proposal) is a separate change. |
| P10 | Public configuration of the candidate. `pipeline.json` has no approved `public_config`, and the 7fcc build predates the label. | Compare the receipt's `publicConfigSha256` with the fingerprint of the approved staging values (`public_config.py`) before applying. |
| P11 | Ledger readers. Only `rebase_release.py` and `registry_gc.py` (via `rebase_release`) read the ledger, plus the new `deploy.sh` check. The app's TypeScript does not. | Retire ledger operations from older checkouts before the first app row. |

## Ordered procedure (scheduler)

Use a new, empty, absolute release directory for this operation. `REPO` is a checkout containing both `7fcc76d4` and `320f938d`.

1. **Plan inputs.** Download the exact-version candidate `.tar.gz` and `.sha256` into the release directory. Read the image ID from the archive:
   ```
   python3 -I -c 'import sys,json,hashlib;sys.path.insert(0,sys.argv[1]);import rebase_app_swap as o;_,m,_=o.scan_archive(sys.argv[2]);e=json.loads(m["manifest.json"]);print(e[0]["RepoTags"],"sha256:"+hashlib.sha256(m[e[0]["Config"]]).hexdigest())' "$PWD/deploy/aws/mum" /abs/320f938d2c96.tar.gz
   ```
   Do the same for the 7fcc archive.
2. **Write `app-plan.json`:**
   ```json
   {"schemaVersion":1,"operation":"app-swap","ledgerGeneration":<N>,"agentCommit":"7fcc76d4efdbf0c400039640cdee13974b727b4d",
    "from":{"tag":"7fcc76d4efdb","gitSha":"7fcc76d4efdbf0c400039640cdee13974b727b4d","imageId":"<7fcc image ID>"},
    "to":{"tag":"320f938d2c96","gitSha":"320f938d2c964f20a4e3a45847760b025c3d056f","imageId":"<candidate image ID>","checksumSha256":"<sha256 of the marker file>"},
    "undoes":null,"installerSha256":"<P1>"}
   ```
   `agentCommit` must equal the AMI 1.0.32 bake's `agentCommit` (release32 required app = bake = 7fcc). Verify it from the release32 plan's `bake` before writing.
3. `deploy/aws/mum/rebase-release.sh app-archive-check --plan <abs plan> --archive <abs tar.gz> --runtime <abs runtime.tar.gz> --checksum <abs .sha256> --source-repo <REPO> --apply` writes `app-archive-receipt.json` with the inspected evidence and the three artifacts' absolute paths. It refuses unless the marker pins both archives, the image matches the target source, the runtime files are byte-identical to the baked commit, and an entry named `cron` (if any) is a directory, as `install-host.sh` requires. `app-swap` repeats this inspection; the receipt alone proves nothing. Before applying, compare the receipt's `publicConfigSha256` (P10).
4. **Pre-stage the restore plan** in a second directory: `operation: app-restore`, `from` and `to` reversed (so `from.tag` is `320f938d2c96`), `to.tag: 7fcc76d4efdb`, `to.checksumSha256: 20236fc8…`, `undoes`: the swap plan's SHA-256, `ledgerGeneration: N+2`. Run step 3 for it against the 7fcc archive now, so rollback needs no new artifact work.
5. **Dry run.** `rebase-release.sh app-swap --plan <abs> --source-repo <REPO>` prints `DRY RUN: would probe, append pending app-swap generation N+1 and send one install`. It reads only the app secret, under `app-secret.lock`. There is no SSM, S3 or ledger write.
6. **Apply.** Run the same command with `--apply`. It reads `install-host.sh` once, checks that snapshot against `installerSha256` and sends exactly those bytes, whatever later happens to the file. It reads the secret under `app-secret.lock` and checks the before-probe (P7, live = from). It then fsyncs the pending row N+1, sends exactly one install, runs the after-probe and appends a completed row N+2. It prints `app-swap completed generation N+2 … kill switch remains closed`.

**Stop conditions:**
- **Refused before the pending row is written:** nothing changed. Fix the input and rerun.
- **Lost reply, timeout or crash:** rerun the same `--apply`. It resumes the same command by journal or comment and never sends a second install.
- **`one-shot SSM command failed` or `post-install state differs`:** do not rerun. Go to step 7.
- **`staging host is not proven quiescent; retain the fence`** after the install: the host is at the expected state, but the deploy lock was held, a timer service was running, or an SSM command for this host (or one addressed only by `Targets`) was still pending or executing. Another install could still replace the app, so the row stays pending. Rerunning the same `--apply` re-probes without resending; otherwise go to step 7. The account-wide listing can briefly still show this operation's own just-finished probe as executing, so a repeat of this refusal right after a probe is not by itself evidence of other work.
- **`archive receipt does not match the inspected artifacts; run app-archive-check`:** before any AWS call, `app-swap` re-inspects the artifacts at the receipt's recorded absolute paths and requires exactly the recorded result. A hand-written or stale receipt, or artifacts moved, deleted or replaced since step 3, refuse here. Keep both plans' artifacts, including the pre-staged 7fcc restore artifacts, at their recorded paths until the row is terminal.
- **`app secret changed while pending; manual reconciliation required`:** the app secret's `VersionId` differs from the pending row's `before.secretVersionId`. The installer re-renders the environment from the current secret, so resuming would change non-app state, and after an ambiguous install the rendered version is unknown. Neither `app-swap` nor `app-swap-reconcile` will close the row. Do not write the app secret, including admission-gate updates, while an app row is pending. If it happens, the scheduler decides manually from host evidence.
- **`uncertain SSM submission; reconcile command before retry`:** the journal is `submitting` with no command ID, and the SSM listing shows zero or several matching comments. Wait for SSM's eventual consistency and rerun the same command. If it persists, the fence stays in place and the scheduler decides manually. Never write a new plan to get around it.

7. **Reconcile.** Run `rebase-release.sh app-swap-reconcile --plan <abs>` without `--apply`, then with it. It requires all of this generation's SSM commands to be terminal, two probes with the deploy lock free and a stable app and image, no running timer service, and no in-flight SSM command. It then closes the row as:
   - `completed` if the host is exactly at the expected state (SHA, image ID, `compose.env` tag still resolving to that image ID, `/api/health` through Caddy serving that SHA, deployment, all six timers running). The swap's own after-probe uses the same test;
   - `aborted` if the host is exactly at the before-state, on the same terms;
   - otherwise it refuses with `manual reconciliation required` and a nonsecret diff.

   Typical manual cases are timers left stopped, or `compose.env` already naming the candidate while the old container still runs (the installer writes it before `up`). Restore exactly the recorded value (the six timers enabled and active, or `OS_STAGING_TAG=<from.tag>`) with one reviewed command, then reconcile again. Never use `ledger-adopt-app` or `deploy.sh install` to close an app row. A new attempt needs a new plan at the new generation.
8. **Technical completion, with KS1 closed.**
   - Ledger row N+2 is a completed `app-swap`.
   - Public `/api/health` returns 200.
   - The served shell bundle's SHA-256 equals the reviewed `d5964836…3cb7d5`. Verify the served path first.
   - The scheduler records generation N+2 and replans.
9. **Recovery observation.** Run it under the scheduler's existing rules for the new app identity, then let the scheduler decide whether to reopen admission.
10. **Signed-in acceptance, only after reopening.**
    - Open a copied nested-folder URL in a fresh tab, then reload.
    - Test Forget/reconnect.
    - Check workspace persistence across a restart.
    - Check cache revalidation separately: `max-age=0` is not proof that open tabs refreshed.

## Release attestation (forward swaps only)

Before a forward `app-swap` writes its pending row, in dry run and apply, `release_attestation.py` reads GitHub with the operator's `gh` login and refuses (`unattested release source: ...`) unless:

- `to.gitSha` is on `main`, or is in an open or merged pull request whose head branch is in this repository (not a fork);
- every required check of the `main` ruleset (`REQUIRED_CHECKS`) has, as its latest run on exactly that SHA, `completed`/`success`, reported by `github-actions` or `github-advanced-security`. A squash commit on `main` never gets the pull-request-only `DCO` run, so for a `main` commit only, the checks of its one merged same-repository pull request head are accepted instead (`checkedCommit` in the evidence);
- the operator checkout running the tool has no uncommitted tracked changes and its HEAD is held the same way. A reviewed-source exception therefore takes effect only after it is pushed and reviewed.

The evidence (pull requests, check run IDs and the operator commit) is written to `app-release-attestation.json` beside the plan, bound by `planSha256`, just before the pending row. Plan and ledger shapes are unchanged.

`app-restore` is exempt and never contacts GitHub: it can only undo the latest completed swap to its recorded before-state, and a rollback must work while GitHub is unreachable or the candidate's CI is red. Like the ledger, this is cooperative: `deploy.sh install` and raw SSM can still bypass it.

## Rollback

- **Before the pending row:** nothing to undo.
- **Pending:** step 7 only.
- **After a completed swap:** run `rebase-release.sh app-swap --plan <restore plan> --source-repo <REPO> [--apply]`. It is the same one-send, probe and reconcile path. The ledger accepts it only as an undo of that exact swap, back to that swap's recorded before SHA and image ID. It uses the same installer, so it has the same restart and timer effects.
- **If a restore itself aborts,** the ledger's latest app row is the aborted restore. It cannot be restored again; returning to 7fcc then needs a fresh reviewed `app-swap` plan from the candidate.
- It restores the app image only. Environment files are re-rendered from the then-current secret. Secrets, the database schema, the Worker and the AMI tuple are not restored by it.


## Explicit image-store identities (plan version 2)

Version 1 is retained for classic Docker image stores: its imageId is the image
config digest. It is refused on a containerd image store, even if a caller tries
to substitute a config ID for the observed runtime ID. The operator reads
Docker Engine's driver and driver-type status in every before, after and
reconciliation probe. Unknown or ambiguous stores refuse.

Use schemaVersion 2 for containerd, or for an explicitly bound classic-store
plan. Add imageStore with exactly classic or containerd. Add configId to BOTH
from and to. Existing imageId remains the runtime ID recorded by Docker's
container/image inspection and by the ledger; it is never normalized:
- classic: imageId must equal configId;
- containerd: imageId must equal the digest of the archive index.json's single
  tagged descriptor, and must differ from configId. The descriptor may identify
  a manifest or one nested index containing exactly one runnable image.

Version 2 additionally requires from.checksumSha256, from.archivePath,
from.checksumPath and from.runtimePath. The three paths must be absolute and
name the retained original app artifacts. These are evidence inputs only;
neither app-swap nor app-restore rebuilds or rewrites them. app-archive-check
checks the target artifacts supplied by the existing CLI arguments AND these
from artifacts. Its receipt records both identities and both inspected archive
sets; app-swap re-inspects all of them before any host admission or pending row.

For each v2 archive, the existing exact tag, config/source/linux-amd64 and
marker/runtime checks remain in force. The new identity check follows the
tagged descriptor through hash- and size-checked content-addressed index,
manifest and config blobs to exactly configId. Every declared runnable platform
must be linux/amd64 and the config must agree. A nested index permits one
runnable manifest and nonrunnable attestations only: their descriptor/content
hashes and sizes, unknown/unknown descriptor/config platform and exact subject digest are checked,
and they cannot introduce tags. Extra runnable manifests, deeper indexes,
ambiguous descriptors, unexpected tags or links to another config refuse.
The tagged descriptor digest, runnable manifest digest and config digest are
recorded separately; an index digest is not called a config digest.

Pre-stage the reverse v2 restore with the SAME imageStore, reversed exact
runtime/config identities, the retained from archive pins/paths for its then
current app, its original target marker and the exact forward plan hash in
undoes. Ledger appImageId continues to mean the actual runtime image ID. The
ledger's existing plan hash binds the richer identity and store fields; tuple,
registry, gate, secret-version, source allowlist, runtime15, timer, lock,
quiescence and one-shot journal rules are unchanged.

For a v2 pending operation, app-swap-reconcile additionally requires
--source-repo and rechecks both artifact sets before probing. Retain all
recorded artifact paths until the operation is terminal. A different live store
or a missing/changed artifact retains the pending fence. A restore cannot change
stores, and changing the plan's image IDs alone is not an admission repair. The same
store detector is asserted immediately before and after the unchanged installer
inside its one-shot command; this does not add another install or submission.

This change is in the operator only. The staging installer and every runtime
archive member are unchanged. A reviewed newer operator can validate qualified
S3/S4 app sources against the baked S3 agent without claiming that the operator
source itself is the app or baked source. Actual host-store readback and normal
release/lease/gate authorization are still required; offline tests and archive
checks alone do not authorize a live swap.


The one-shot command keeps SSM's 900-second execution limit. Each pre/post
Docker info detector has a 10-second subprocess deadline, the enclosing
installer subprocess has 750 seconds, and the existing Node readback has 60:
830 seconds in total, leaving 70 seconds for command/process overhead. Only
the enclosing deadline changes; install-host.sh bytes stay unchanged.
