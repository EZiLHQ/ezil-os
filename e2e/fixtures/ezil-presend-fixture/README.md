# EZiL QA pre-send failure fixture

A disposable QA extension, **not a product extension and never a build input**. The computer image builds from
`worker/` and the app image excludes `**/e2e`. On one confirmed command it asks the real EZiL Models provider for one
GPT-6.1 Sol request whose only message is empty. The Responses builder refuses that before anything is sent or
charged (`local_request_empty`). The real chain then runs:

```
ezil-models failure record (provider/unexpected_error, stage admission, client key, no Gateway id or status)
  -> _ezil.appFailure -> workbench -> Worker diagnostic bridge -> shell projection `ai_presend_failed`
  -> /api/shell/telemetry -> ezil_error_events -> minute sweep -> ezil_telemetry_alerts (queued; no mailer on staging)
```

The fixture is bounded:
- it activates only on its command;
- it asks for modal confirmation;
- it makes at most one request per window, with no retry;
- it keeps no storage and sends no telemetry of its own.

It sends the fixed, labelled `_capturingTokenCorrelationId` `f1f1f1f1-0000-4000-8000-0000000000a1`, which ezil-models
records as the failure's `vscodeRequestId`. That is fixture input, not a workbench id.

The trigger is pinned by `extensions/ezil-models/tests/app-failure-transport.test.ts` ("presend QA fixture trigger").
If `local_request_empty` is ever reclassified (moved out of `UNCLASSIFIED` in `tests/failure.test.ts`), this fixture
no longer alerts: change both together.

## Preconditions (all, checked right before the run)

1. The release lead says the new app **and** the new computer image are live on staging, image no later than app.
2. A QA staging account (not a member's) whose plan includes GPT-6.1 Sol and is confirmed. Its Code window must be
   opened fresh on a computer running the new image.
3. The read-only preflight passes (`ok: true`). Build the SSM parameters:
   `python3 -I e2e/fixtures/ezil-presend-fixture/ssm-params.py preflight <scratch>/preflight.json`.
   Send them with `aws ssm send-command --document-name AWS-RunShellScript --parameters file://<scratch>/preflight.json`
   to the host that runs `ezil-os-staging-web-1`, then read the result with `get-command-invocation`. The preflight
   blocks on:
   - `mail_key_present`: **abort**. Mail must stay off on staging; the queued alert and the feedback backlog would send.
   - an `ai_presend_failed` alert inside its 6 h cooldown, or its events inside the 30 min scan window: a working fix
     would show no new alert;
   - the scanner not seen in 5 minutes, or a full queue;
   - `bundleHasPresend: false`. If it is `null`, check that the served
     `https://os-staging.ezil.work/os/bundle.min.js` contains `ai_presend_failed`.
4. Use a fresh EZiL OS page: the shell sends each telemetry code a bounded number of times per page.

## Run

1. Package outside the repository:
   `python3 -I e2e/fixtures/ezil-presend-fixture/package-vsix.py <scratch>/ezil-qa-presend-fixture-0.0.1.vsix`.
2. Record `T0` from `date -u +%Y-%m-%dT%H:%M:%SZ`.
3. In the QA Code window: Extensions view, `...`, **Install from VSIX...**, then choose the file.
4. Command Palette: **EZiL QA: Induce one pre-send failure (fixture)**, then **Induce once**. If VS Code asks whether
   the extension may use language models, allow it.
5. The fixture's output must say `REFUSED BEFORE SENDING (expected)`. In **Output > EZiL Models**, copy the JSON line
   with `"error_code":"local_request_empty"`, `"origin":"local"`, `"attempts":0`, `"http_status":null` and
   `"request_id":null`; keep its `client_request_id`. Anything else (another code, `UNEXPECTED`, a consent refusal):
   stop and report.
6. **Uninstall now, before anything else:** Extensions view, the fixture, **Uninstall**, then reload the window. Search
   `ezil-qa` to confirm it is gone. Home may persist, so it must not wait for the computer to stop.
7. Wait at least two minutes: one telemetry flush plus one minute sweep.
8. Read-only verify:
   `python3 -I e2e/fixtures/ezil-presend-fixture/ssm-params.py verify <T0> <client_request_id> <scratch>/verify.json`,
   sent the same way. Every check must be `true`:
   - `oneIdentityFreeEvent`: one `ai_presend_failed` event at `ezil-os:apps/code#aiRequest`, no computer or
     correlation id;
   - `oneQueuedUnsentAlert`: one alert row for it, one user, `attempts` 0, not accepted, no provider receipt;
   - `traceNothingSent`: the trace row for that client key is `failed` with `attempts` 0 and `wireBytes` null;
   - `mailStillOff`.

## What it leaves (no write removes any of it)

- One telemetry event, kept for the normal telemetry retention.
- One queued, unsent alert row. It holds staging's `ai_presend_failed` cooldown for 6 hours and expires unsent after
  24 hours.
- One AI request trace row.
- The workbench's language-model access grant for `ezil-qa.ezil-qa-presend-fixture`, inert once the fixture is
  uninstalled.

There is no feedback report, no mail and no inference request or charge. The catalog read before building is the
normal one.

## Local checks

- `node --test e2e/fixtures/ezil-presend-fixture/fixture-test.cjs`: the fixture against a fake `vscode`.
- `bun test --cwd extensions/ezil-models tests/app-failure-transport.test.ts`: the provider side of the same input.
- `verify-staging.cjs` was run against the real `0001`, `0024` and `0025` migrations on a disposable loopback
  PostgreSQL, seeded empty and seeded with a passing run.
- Not covered locally: VS Code's own `vscode.lm` marshalling of an empty message from a third-party extension, and its
  consent prompt. The staging run is the first real check of both.
