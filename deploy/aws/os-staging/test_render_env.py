import base64
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("render_env", Path(__file__).with_name("render-env.py"))
renderer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renderer)


class RenderEnvTests(unittest.TestCase):
    def setUp(self):
        self.values = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}

    def test_unknown_key_refused(self):
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "UNKNOWN": "synthetic"})
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "EZIL_AWS_ARBITRARY": "synthetic"})

    def test_retained_rebase_approval_is_private_and_staging_only(self):
        key = "EZIL_AWS_RETAINED_REBASE_APPROVAL"
        raw = '{"v":1,"syntheticPin":"fixture-only"}'
        values = {**self.values, key: raw}
        self.assertEqual(renderer.validate(values, "staging"), values)
        (app, cron), names = self.render_fixture(values)
        self.assertIn(f"{key}={raw}", app.decode().splitlines())
        self.assertNotIn(raw, names)
        self.assertNotIn(key, cron.decode())
        with self.assertRaisesRegex(renderer.RenderError, "staging-only"):
            renderer.validate(values, "production")
        with self.assertRaisesRegex(renderer.RenderError, "byte limit"):
            renderer.validate({**self.values, key: "x" * 4097}, "staging")

    def test_retained_rebase_approval_carries_the_paused_hop_fields_only_on_staging(self):
        # The app's strict schema (aws-retained-rebase.ts) owns the shape; the renderer forwards it verbatim on staging.
        key = "EZIL_AWS_RETAINED_REBASE_APPROVAL"
        raw = json.dumps({"schemaVersion": 1, "computerId": "22222222-2222-4222-8222-222222222222",
                          "ownerUserId": "11111111-1111-4111-8111-111111111111", "sourceGeneration": 3,
                          "sourceLeaseEpoch": 7, "sourceFenceToken": "33333333-3333-4333-8333-333333333333",
                          "sourceLowerDigest": "sha256:" + "a" * 64, "activeManifestSha256": "b" * 64,
                          "retainedManifestSha256": "c" * 64, "interveningManifestSha256": "d" * 64,
                          "secondInterveningManifestSha256": "e" * 64,
                          "pausedLaunchExpiresAt": "2026-12-06T18:00:00.000Z"}, separators=(",", ":"))
        values = {**self.values, key: raw}
        self.assertEqual(renderer.validate(values, "staging"), values)
        (app, cron), names = self.render_fixture(values)
        self.assertIn(f"{key}={raw}", app.decode().splitlines())
        self.assertNotIn(raw, names)
        self.assertNotIn(key, cron.decode())
        with self.assertRaisesRegex(renderer.RenderError, "staging-only"):
            renderer.validate(values, "production")

    def test_auto_update_cohort_is_optional_and_preserves_retained_bridge_key(self):
        cohort = {"EZIL_AWS_AUTO_REBASE": "1",
                  "EZIL_AWS_AUTO_REBASE_COMPUTER_IDS": "22222222-2222-4222-8222-222222222222"}
        self.assertTrue(cohort.keys() <= renderer.OPTIONAL)
        self.assertTrue(cohort.keys().isdisjoint(renderer.REQUIRED))
        self.assertIn("EZIL_AWS_RETAINED_REBASE_APPROVAL", renderer.OPTIONAL)
        self.assertEqual(renderer.validate({**self.values, **cohort}), {**self.values, **cohort})

    def test_oauth_consent_is_staging_only_and_exact(self):
        consent = {"EZIL_OAUTH_CONSENT_ENABLED": "true",
                   "EZIL_OAUTH_CONSENT_CLIENT_ID": "812c5e0b-5628-45eb-854f-a7b1c8556a24",
                   "EZIL_OAUTH_CONSENT_REDIRECT_URI": "https://chat.ezil.work/auth/callback"}
        self.assertEqual(renderer.validate({**self.values, **consent}, "staging"), {**self.values, **consent})
        with self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
            renderer.validate({**self.values, **consent}, "production")
        for key, bad in (("EZIL_OAUTH_CONSENT_ENABLED", "1"), ("EZIL_OAUTH_CONSENT_ENABLED", "false"),
                         ("EZIL_OAUTH_CONSENT_CLIENT_ID", "812C5E0B-5628-45EB-854F-A7B1C8556A24"),
                         ("EZIL_OAUTH_CONSENT_CLIENT_ID", "not-a-uuid"),
                         ("EZIL_OAUTH_CONSENT_REDIRECT_URI", "https://chat.ezil.work/auth/callback/"),
                         ("EZIL_OAUTH_CONSENT_REDIRECT_URI", "https://evil.example/auth/callback")):
            with self.subTest(key=key, bad=bad), self.assertRaisesRegex(renderer.RenderError, "OAuth consent"):
                renderer.validate({**self.values, **consent, key: bad}, "staging")
        for key in consent:
            partial = {k: v for k, v in consent.items() if k != key}
            with self.subTest(missing=key), self.assertRaisesRegex(renderer.RenderError, "OAuth consent"):
                renderer.validate({**self.values, **partial}, "staging")

    def test_qa_password_signin_is_staging_only_and_exact(self):
        # The receiver (app/src/server/auth/qa-password-consent.ts readQaSignInConfig) is off unless all of this holds.
        alice = "0a1b2c3d-0000-4000-8000-00000000a11c=qa-alice@example.com"
        bob = "0a1b2c3d-0000-4000-8000-0000000000b0=qa-bob@example.com"
        qa = {"EZIL_QA_PASSWORD_SIGNIN": "enabled", "EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS": f"{alice},{bob}"}
        consent = {"EZIL_OAUTH_CONSENT_ENABLED": "true",
                   "EZIL_OAUTH_CONSENT_CLIENT_ID": "812c5e0b-5628-45eb-854f-a7b1c8556a24",
                   "EZIL_OAUTH_CONSENT_REDIRECT_URI": "https://chat.ezil.work/auth/callback"}
        values = {**self.values, "NEXT_PUBLIC_SUPABASE_URL": "https://13-203-99-168.sslip.io", **consent, **qa}
        self.assertNotIn("EZIL_QA_PASSWORD_SIGNIN", renderer.OPTIONAL)
        self.assertEqual(renderer.validate(values, "staging"), values)
        (app, cron), names = self.render_fixture(values)
        for key, value in qa.items():
            self.assertIn(f"{key}={value}", app.decode().splitlines())
            self.assertNotIn(value, names)
            self.assertNotIn(key, cron.decode())
        # Production never knows the keys, whatever their value, even beside otherwise valid production values.
        production = {**self.values, "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work", "SUPABASE_DATABASE_URL": PRODUCTION_DB,
                      "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic", "STRIPE_SECRET": "sk_live_synthetic"}
        self.assertEqual(renderer.validate(production, "production"), production)
        for extra in (qa, {"EZIL_QA_PASSWORD_SIGNIN": "enabled"}, {"EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS": qa["EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS"]}):
            with self.subTest(production=sorted(extra)), self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
                renderer.validate({**production, **extra}, "production")
        # Loose values: the flag is exactly enabled, and the accounts exactly two distinct lower-case UUID=email pairs.
        carol = "0a1b2c3d-0000-4000-8000-0000000000c0=qa-carol@example.com"
        for key, bad in (("EZIL_QA_PASSWORD_SIGNIN", "true"), ("EZIL_QA_PASSWORD_SIGNIN", "1"),
                         ("EZIL_QA_PASSWORD_SIGNIN", "Enabled"), ("EZIL_QA_PASSWORD_SIGNIN", "disabled"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", alice),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},{bob},{carol}"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},{bob},"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice}, {bob}"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice};{bob}"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},{alice}"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},0a1b2c3d-0000-4000-8000-0000000000b0=qa-alice@example.com"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},0a1b2c3d-0000-4000-8000-00000000a11c=qa-bob@example.com"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice.upper()},{bob}"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},0a1b2c3d-0000-4000-8000-0000000000b0=QA-Bob@example.com"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},bob=qa-bob@example.com"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},0a1b2c3d-0000-0000-0000-0000000000b0=qa-bob@example.com"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},0a1b2c3d-0000-4000-8000-0000000000b0=qa-bob@localhost"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},0a1b2c3d-0000-4000-8000-0000000000b0="),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},{bob}=x"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", f"{alice},qa-bob@example.com=0a1b2c3d-0000-4000-8000-0000000000b0"),
                         ("EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS", "*")):
            with self.subTest(key=key, bad=bad), self.assertRaisesRegex(renderer.RenderError, "QA password sign-in requires enabled"):
                renderer.validate({**values, key: bad}, "staging")
        for key in qa:
            with self.subTest(surrounding_space=key), self.assertRaises(renderer.RenderError):
                renderer.validate({**values, key: f" {values[key]}"}, "staging")
        # Partial: one key without the other.
        for key in qa:
            partial = {k: v for k, v in values.items() if k != key}
            with self.subTest(missing=key), self.assertRaisesRegex(renderer.RenderError, "QA password sign-in requires enabled"):
                renderer.validate(partial, "staging")
        # The same gate as the receiver: the consent triple and the pinned preview issuer.
        without_consent = {k: v for k, v in values.items() if k not in consent}
        for name, bad in (("no consent", without_consent),
                          ("another issuer", {**values, "NEXT_PUBLIC_SUPABASE_URL": "synthetic-value-never-log-1234567890"}),
                          ("the issuer with a trailing slash", {**values, "NEXT_PUBLIC_SUPABASE_URL": "https://13-203-99-168.sslip.io/"})):
            with self.subTest(name), self.assertRaisesRegex(renderer.RenderError, "requires OAuth consent and the preview issuer"):
                renderer.validate(bad, "staging")
        # Positive control: consent and the preview issuer on their own are still fine without the QA keys.
        without_qa = {k: v for k, v in values.items() if k not in qa}
        self.assertEqual(renderer.validate(without_qa, "staging"), without_qa)

    def test_stage_retained_boot_allowance_is_staging_only_and_exact(self):
        key = "EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE"
        enroll = {"EZIL_AWS_ENROLL_URL": "https://os-staging.ezil.work/api/compute/aws/enroll"}
        raw = ('{"schemaVersion":1,"ownerUserId":"11111111-1111-4111-8111-111111111111",'
               '"computerId":"9cbb45b7-706f-4f9f-a32f-f8c1a5e0e871"}')
        values = {**self.values, **enroll, key: raw}
        self.assertNotIn(key, renderer.OPTIONAL)
        self.assertEqual(renderer.validate(values, "staging"), values)
        (app, cron), names = self.render_fixture(values)
        self.assertIn(f"{key}={raw}", app.decode().splitlines())
        self.assertNotIn(raw, names)
        self.assertNotIn(key, cron.decode())
        # Production never accepts it, whatever its value.
        with self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
            renderer.validate(values, "production")
        with self.assertRaisesRegex(renderer.RenderError, "staging-only"):
            renderer.validate_retained_boot(values, "production")
        # Only beside the staging enroll URL (the app ignores it anywhere else).
        for url in (None, "https://os.ezil.work/api/compute/aws/enroll", "https://os-staging.ezil.work/api/compute/aws/enroll/"):
            bad = {k: v for k, v in values.items() if k != "EZIL_AWS_ENROLL_URL"}
            if url is not None:
                bad["EZIL_AWS_ENROLL_URL"] = url
            with self.subTest(url=url), self.assertRaisesRegex(renderer.RenderError, "staging enroll URL"):
                renderer.validate(bad, "staging")
        owner, computer = "11111111-1111-4111-8111-111111111111", "9cbb45b7-706f-4f9f-a32f-f8c1a5e0e871"
        for bad in ('{"schemaVersion":2,"ownerUserId":"%s","computerId":"%s"}' % (owner, computer),
                    '{"schemaVersion":true,"ownerUserId":"%s","computerId":"%s"}' % (owner, computer),
                    '{"schemaVersion":1.0,"ownerUserId":"%s","computerId":"%s"}' % (owner, computer),
                    '{"schemaVersion":"1","ownerUserId":"%s","computerId":"%s"}' % (owner, computer),
                    '{"schemaVersion":1,"ownerUserId":"%s","computerId":"%s"}' % (owner, computer.upper()),
                    '{"schemaVersion":1,"ownerUserId":"%s","computerId":"*"}' % owner,
                    '{"schemaVersion":1,"ownerUserId":"%s"}' % owner,
                    '{"schemaVersion":1,"ownerUserId":"%s","computerId":"%s","volumeId":"vol-1"}' % (owner, computer),
                    '{"schemaVersion":1,"ownerUserId":"%s","computerId":"%s","computerId":"%s"}' % (owner, computer, computer),
                    '[1]', 'not json', '{"schemaVersion":NaN}',
                    '{"schemaVersion":1,"ownerUserId":"%s",%s"computerId":"%s"}' % (owner, " " * 512, computer)):
            with self.subTest(bad=bad[:60]), self.assertRaisesRegex(renderer.RenderError, "Retained boot allowance"):
                renderer.validate({**values, key: bad}, "staging")

    def test_owner_update_permit_is_staging_only_and_exact(self):
        key = "EZIL_AWS_OWNER_UPDATE_PERMIT"
        enroll = {"EZIL_AWS_ENROLL_URL": "https://os-staging.ezil.work/api/compute/aws/enroll"}
        permit = {"schemaVersion": 1, "computerId": "22222222-2222-4222-8222-222222222222",
                  "ownerUserId": "11111111-1111-4111-8111-111111111111", "sourceGeneration": 3, "sourceLeaseEpoch": 7,
                  "sourceFenceToken": "33333333-3333-4333-8333-333333333333", "sourceLowerDigest": "sha256:" + "a" * 64,
                  "targetManifestSha256": "b" * 64, "expiresAt": "2026-12-06T22:00:00.000Z"}
        raw = json.dumps(permit, separators=(",", ":"))
        values = {**self.values, **enroll, key: raw}
        self.assertNotIn(key, renderer.OPTIONAL)
        self.assertEqual(renderer.validate(values, "staging"), values)
        (app, cron), names = self.render_fixture(values)
        self.assertIn(f"{key}={raw}", app.decode().splitlines())
        self.assertNotIn(raw, names)
        self.assertNotIn(key, cron.decode())
        with self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
            renderer.validate(values, "production")
        with self.assertRaisesRegex(renderer.RenderError, "staging-only"):
            renderer.validate_owner_update_permit(values, "production")
        bad_url = {**values, "EZIL_AWS_ENROLL_URL": "https://os.ezil.work/api/compute/aws/enroll"}
        with self.assertRaisesRegex(renderer.RenderError, "staging enroll URL"):
            renderer.validate(bad_url, "staging")
        for change in ({"schemaVersion": 2}, {"schemaVersion": True}, {"computerId": "ABCDEF22-2222-4222-8222-222222222222"},
                       {"computerId": "*"}, {"sourceGeneration": 0}, {"sourceGeneration": True}, {"sourceLeaseEpoch": "7"},
                       {"sourceLowerDigest": "a" * 64}, {"targetManifestSha256": "B" * 64}, {"expiresAt": "2026-12-06T22:00:00Z"},
                       {"allowRetainedTarget": True}):
            bad = json.dumps({**permit, **change}, separators=(",", ":"))
            with self.subTest(change=change), self.assertRaisesRegex(renderer.RenderError, "Owner update permit"):
                renderer.validate({**values, key: bad}, "staging")
        for bad in ({k: v for k, v in permit.items() if k != "expiresAt"},):
            with self.assertRaisesRegex(renderer.RenderError, "Owner update permit"):
                renderer.validate({**values, key: json.dumps(bad)}, "staging")
        for bad in ('[1]', 'not json', '{"schemaVersion":NaN}', raw[:-1] + "," + " " * 1024 + '"x":1}',
                    raw[:-1] + ',"computerId":"22222222-2222-4222-8222-222222222222"}'):
            with self.subTest(bad=bad[:40]), self.assertRaisesRegex(renderer.RenderError, "Owner update permit"):
                renderer.validate({**values, key: bad}, "staging")

    def test_stage_retained_boot_rollback_order_needs_the_key_removed_first(self):
        # A renderer built before this key (the rollback tag's) refuses it as unknown, after install stopped the
        # timers: the key must leave the secret BEFORE such a tag is installed (README "Retained boot allowance").
        key = "EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE"
        enroll = {"EZIL_AWS_ENROLL_URL": "https://os-staging.ezil.work/api/compute/aws/enroll"}
        raw = ('{"schemaVersion":1,"ownerUserId":"11111111-1111-4111-8111-111111111111",'
               '"computerId":"9cbb45b7-706f-4f9f-a32f-f8c1a5e0e871"}')
        with patch.object(renderer, "STAGING_RETAINED_BOOT", "NOT_" + key):
            with self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
                renderer.validate({**self.values, **enroll, key: raw}, "staging")
            self.assertEqual(renderer.validate({**self.values, **enroll}, "staging"), {**self.values, **enroll})

    def test_universe_project_repo_origin_is_optional(self):
        # Opening a Universe project in Code (app/src/server/works/project-repo.ts): off unless set.
        universe = {"UNIVERSE_PROJECT_REPO_ORIGIN": "https://universe-staging.example.invalid"}
        self.assertEqual(renderer.validate({**self.values, **universe}), {**self.values, **universe})
        self.assertIn("UNIVERSE_PROJECT_REPO_ORIGIN", renderer.OPTIONAL)
        self.assertNotIn("UNIVERSE_PROJECT_REPO_ORIGIN", renderer.REQUIRED)

    def test_assignment_receipt_and_pilot_jobs_are_staging_only(self):
        origins = {"BILLING_FUNDING_URL": renderer.STAGING_FUNDING_URL,
                   "UNIVERSE_PROJECT_REPO_ORIGIN": "https://universe-staging.ezil.work"}
        proof = {renderer.ASSIGNMENT_RECEIPT_KEY: "local-test-value-" * 3,
                 renderer.ASSIGNMENT_PILOT_JOBS: "8,9,10"}
        configured = {**self.values, **origins, **proof}
        self.assertEqual(renderer.validate(configured), configured)
        self.assertEqual(renderer.validate(self.values), self.values)
        for key in proof:
            with self.subTest(key=key), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.values, key: proof[key]}, "production")
        for changes in ({"BILLING_FUNDING_URL": "https://ai.ezil.work"},
                        {"UNIVERSE_PROJECT_REPO_ORIGIN": "https://universe.ezil.work"},
                        {renderer.ASSIGNMENT_RECEIPT_KEY: "short"},
                        *({renderer.ASSIGNMENT_PILOT_JOBS: value} for value
                          in ("", "*", "08", "9,9", "9, 10", "11" * 6, ",".join(map(str, range(1, 52)))))):
            with self.subTest(changes=list(changes)), self.assertRaises(renderer.RenderError):
                renderer.validate({**configured, **changes})

    def test_the_old_works_origin_name_is_refused(self):
        # Renamed when the authority moved to Universe: a secret still holding the old key fails rendering.
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "EZIL_WORKS_PROJECT_REPO_ORIGIN": "https://works.example.invalid"})

    def test_feedback_keys_are_optional(self):
        # In-product feedback (docs/feedback-migration.md): off unless set, so
        # every key is optional and none is required for a working app.
        feedback = {"EZIL_OS_FEEDBACK": "1", "EZIL_OS_FEEDBACK_SCREENSHOTS": "1",
                    "FEEDBACK_PILOT_EMAILS": "a@example.com,b@example.com",
                    "FEEDBACK_ADMIN_EMAILS": "contact@ezil.work", "FEEDBACK_SMTP2GO_API_KEY": "synthetic-provider-key"}
        self.assertEqual(renderer.validate({**self.values, **feedback}), {**self.values, **feedback})
        self.assertTrue(set(feedback) <= renderer.OPTIONAL)
        self.assertFalse(set(feedback) & renderer.REQUIRED)
        renderer.validate(dict(self.values))
        # The floating-controls pill is not part of this build; its flag stays refused.
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "EZIL_OS_FLOATING_CONTROLS": "1"})
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "EZIL_OS_FEEDBACK": ""})

    def test_telemetry_admin_emails_is_optional_and_forwarded_exactly(self):
        # The telemetry and AI-trace admin pages read this exact key; off (no admin) unless set.
        key = "TELEMETRY_ADMIN_EMAILS"
        self.assertIn(key, renderer.OPTIONAL)
        self.assertNotIn(key, renderer.REQUIRED)
        raw = "contact@ezil.work,ops+alerts@example.invalid"
        values = {**self.values, key: raw}
        self.assertEqual(renderer.validate(values), values)
        (app, cron), names = self.render_fixture(values)
        rendered = dict(line.split("=", 1) for line in app.decode().splitlines())
        self.assertEqual(rendered[key], raw)
        self.assertEqual(names.splitlines(), sorted(values))
        self.assertNotIn(raw, names)
        self.assertNotIn(key, cron.decode())
        renderer.validate(dict(self.values))  # absent stays valid
        for unknown in ("TELEMETRY_ADMIN_EMAIL", "TELEMETRY_ADMIN_EMAILS_EXTRA", "AI_TRACES_GATEWAY_CONSOLE_ORIGIN"):
            with self.subTest(key=unknown), self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
                renderer.validate({**self.values, unknown: raw})

    def test_native_lifecycle_deployments_render_as_the_same_single_line_as_legacy_json(self):
        key = renderer.LIFECYCLE_DEPLOYMENTS_KEY
        deployments = {"ap-south-1": {"releases": [{"label": 'synthetic-é-$-#-"\n'}]}}
        raw = json.dumps(deployments, separators=(",", ":"))
        native = {**self.values, key: deployments}
        self.assertEqual(renderer.validate(native), {**self.values, key: raw})
        self.assertIs(native[key], deployments)
        self.assertEqual(self.render_fixture(native), self.render_fixture({**self.values, key: raw}))

    def test_native_lifecycle_form_is_narrow_and_keeps_environment_checks(self):
        key = renderer.LIFECYCLE_DEPLOYMENTS_KEY
        for value in ([{}], None, True, 12):
            with self.subTest(value=value), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.values, key: value})
        with self.assertRaisesRegex(renderer.RenderError, "Expected nonempty strings"):
            renderer.validate({**self.values, "EZIL_AWS_IDENTITY_CERTS": {}})
        with self.assertRaisesRegex(renderer.RenderError, "Invalid lifecycle deployments JSON"):
            renderer.validate({**self.values, key: {"ap-south-1": {"releases": [float("nan")]}}})
        with self.assertRaisesRegex(renderer.RenderError, "Staging refuses production"):
            renderer.validate({**self.values, key: {"ap-south-1": {"origin": renderer.PRODUCTION_API_URL}}})

    def test_standalone_repo_open_flag_is_optional_and_forwarded_exactly(self):
        # Both Git routes (app/src/server/git/staging.ts awsStandaloneGitEnabled) read this exact key; absent means off.
        key = "AWS_STANDALONE_REPO_OPEN_ENABLED"
        self.assertIn(key, renderer.OPTIONAL)
        self.assertNotIn(key, renderer.REQUIRED)
        values = {**self.values, key: "true"}
        self.assertEqual(renderer.validate(values), values)
        (app, cron), names = self.render_fixture(values)
        rendered = dict(line.split("=", 1) for line in app.decode().splitlines())
        self.assertEqual(rendered[key], "true")
        self.assertEqual(names.splitlines(), sorted(values))
        self.assertNotIn(key, cron.decode())
        # Absent stays valid and is never synthesized, so the routes keep their disabled default.
        (app, _), _ = self.render_fixture(dict(self.values))
        self.assertNotIn(key, dict(line.split("=", 1) for line in app.decode().splitlines()))
        for unknown in ("AWS_STANDALONE_REPO_OPEN", "AWS_STANDALONE_REPO_OPEN_ENABLED_EXTRA", "AWS_STANDALONE_GIT_ENABLED"):
            with self.subTest(key=unknown), self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
                renderer.validate({**self.values, unknown: "true"})
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, key: ""})  # the existing non-empty string rule still applies

    def test_claude_panel_models_are_staging_only_and_exactly_the_documented_pair(self):
        pair = {"EZIL_CLAUDE_PANEL_FOREGROUND_MODEL": "claude-sonnet-5-5", "EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-haiku-5-5"}
        self.assertEqual(renderer.STAGING_CLAUDE_PANEL_MODELS, pair)
        self.assertTrue(pair.keys().isdisjoint(renderer.REQUIRED | renderer.OPTIONAL))
        # Each passes the app's own model rule (claude-panel-models.ts), and they differ, so the action can turn on.
        source = (Path(__file__).parents[3] / "app/src/server/lib/compute/claude-panel-models.ts").read_text()
        model = re.compile(re.search(r"const MODEL = /(.+)/;", source).group(1))
        self.assertTrue(all(model.fullmatch(value) for value in pair.values()))
        self.assertNotEqual(*pair.values())
        values = {**self.values, **pair}
        self.assertEqual(renderer.validate(values, "staging"), values)
        (app, cron), names = self.render_fixture(values)
        rendered = dict(line.split("=", 1) for line in app.decode().splitlines())
        self.assertEqual(rendered, values)
        self.assertEqual(names.splitlines(), sorted(values))
        self.assertNotIn("claude-", cron.decode())
        # Absent is valid and never synthesized: the action stays off.
        (app, _), _ = self.render_fixture(dict(self.values))
        self.assertNotIn("EZIL_CLAUDE_PANEL", app.decode())
        refused = [
            {"EZIL_CLAUDE_PANEL_FOREGROUND_MODEL": "claude-sonnet-5-5"},
            {"EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-haiku-5-5"},
            {**pair, "EZIL_CLAUDE_PANEL_FOREGROUND_MODEL": "claude-haiku-5-5", "EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-sonnet-5-5"},
            {**pair, "EZIL_CLAUDE_PANEL_FOREGROUND_MODEL": "claude-opus-5-5"},
            {**pair, "EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-sonnet-5-5"},
        ]
        for extra in refused:
            with self.subTest(extra=extra), self.assertRaisesRegex(renderer.RenderError, "documented staging pair"):
                renderer.validate({**self.values, **extra}, "staging")
        for extra in (pair, {"EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-haiku-5-5"}):
            with self.subTest(production=extra), self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
                renderer.validate({**self.values, **extra}, "production")
        for unknown in ("EZIL_CLAUDE_PANEL_MODEL", "EZIL_CLAUDE_PANEL_FOREGROUND_MODELS", "PANEL_INTENT_FOREGROUND_MODELS"):
            with self.subTest(key=unknown), self.assertRaisesRegex(renderer.RenderError, "Unknown key refused"):
                renderer.validate({**values, unknown: "claude-sonnet-5-5"}, "staging")

    def render_fixture(self, values):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            output = io.StringIO()
            with contextlib.ExitStack() as stack:
                if os.geteuid() != 0:
                    stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                    stack.enter_context(patch.object(renderer.os, "chown"))
                    stack.enter_context(patch.object(renderer.os, "fchown"))
                with contextlib.redirect_stdout(output):
                    renderer.render(values, Path(temporary))
            return tuple((Path(temporary) / name).read_bytes() for name in ("app.env", "cron.env")), output.getvalue()

    def test_admin_entitlement_sender_keys_absence_keeps_existing_output(self):
        key = "EZIL_OS_ADMIN_ENTITLEMENT_SENDER_KEYS"
        self.assertIn(key, renderer.OPTIONAL)
        self.assertNotIn(key, renderer.REQUIRED)
        with patch.object(renderer, "OPTIONAL", renderer.OPTIONAL - {key}):
            before = self.render_fixture(self.values)
        self.assertEqual(self.render_fixture(self.values), before)

    def test_admin_entitlement_sender_keys_json_is_forwarded_verbatim(self):
        key = "EZIL_OS_ADMIN_ENTITLEMENT_SENDER_KEYS"
        public_map = {"synthetic-${NO_EXPAND}-#-quoted": {
            "kty": "OKP", "crv": "Ed25519", "x": "A" * 43}}
        raw = json.dumps(public_map, separators=(",", ":"))
        values = {**self.values, key: raw}
        (app, cron), names = self.render_fixture(values)
        rendered = dict(line.split("=", 1) for line in app.decode().splitlines())
        self.assertEqual(rendered, values)
        self.assertEqual(rendered[key], raw)
        self.assertEqual(json.loads(rendered[key]), public_map)
        self.assertEqual(names.splitlines(), sorted(values))
        self.assertNotIn(raw, names)
        self.assertNotIn(key, cron.decode())

    def test_admin_entitlement_nearby_or_private_key_names_remain_refused(self):
        for key in ("EZIL_OS_ADMIN_ENTITLEMENT_SENDER_KEY",
                    "EZIL_OS_ADMIN_ENTITLEMENT_SENDER_KEYS_EXTRA",
                    "EZIL_OS_ADMIN_ENTITLEMENT_PRIVATE_KEYS",
                    "EZIL_OS_ADMIN_ENTITLEMENT_SIGNING_KEY",
                    "EZIL_GATEWAY_ADMIN_SENDER_KEYS"):
            with self.subTest(key=key), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.values, key: "synthetic"})

    def test_admin_entitlement_value_keeps_existing_string_validation(self):
        for value in (None, False, 1, "", " padded ", "before\nafter", "before\0after"):
            with self.subTest(value=repr(value)), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.values, "EZIL_OS_ADMIN_ENTITLEMENT_SENDER_KEYS": value})

    def test_missing_key_refused(self):
        del self.values["AUTH0_SECRET_ID"]
        with self.assertRaises(renderer.RenderError):
            renderer.validate(self.values)

    def test_newline_and_nul_refused(self):
        for char in ("\n", "\r", "\0"):
            with self.subTest(char=repr(char)), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.values, "AUTH0_SECRET_ID": "before" + char + "after"})

    def test_nonstring_and_empty_refused(self):
        for value in (None, False, 123, "", " padded "):
            with self.subTest(value=value), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.values, "AUTH0_SECRET_ID": value})

    def test_regional_names(self):
        renderer.validate({**self.values, "EZIL_AWS_MAX_RUNNING_AP_SOUTH_1": "1",
                           "EZIL_AWS_APP_CALLER_ROLE_ARN_US_EAST_1": "synthetic"})
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "EZIL_AWS_MAX_RUNNING_AP_SOUTH_1_OOPS": "1"})

    def test_short_cron_secret_refused(self):
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**self.values, "CRON_SECRET": "short"})

    def test_write_is_private_raw_and_prints_names_only(self):
        literal = 'synthetic-$TOKEN-${TOKEN}-#-"-\'-\\-secret-1234567890'
        self.values["CRON_SECRET"] = literal
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            directory = Path(temporary)
            output = io.StringIO()
            # Supports an unprivileged local test runner; on root, check real ownership.
            with contextlib.ExitStack() as stack:
                if os.geteuid() != 0:
                    stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                    stack.enter_context(patch.object(renderer.os, "chown"))
                    stack.enter_context(patch.object(renderer.os, "fchown"))
                with contextlib.redirect_stdout(output):
                    renderer.render(self.values, directory)
            self.assertEqual(output.getvalue().splitlines(), sorted(self.values))
            for value in self.values.values():
                self.assertNotIn(value, output.getvalue())
            for name in ("app.env", "cron.env"):
                details = (directory / name).stat()
                self.assertEqual(stat.S_IMODE(details.st_mode), 0o600)
                if os.geteuid() == 0:
                    self.assertEqual((details.st_uid, details.st_gid), (0, 0))
            self.assertEqual(dict(line.split("=", 1) for line in
                                  (directory / "app.env").read_text().splitlines()), self.values)
            cron = (directory / "cron.env").read_text()
            self.assertEqual(cron, 'CRON_SECRET="' + literal.replace('\\', '\\\\').replace('"', '\\"') + '"\n')
            before = (directory / "app.env").read_bytes()
            with self.assertRaises(renderer.RenderError):
                renderer.render({**self.values, "UNEXPECTED": "synthetic"}, directory)
            self.assertEqual((directory / "app.env").read_bytes(), before)

    def test_cli_errors_do_not_leak_values(self):
        for error in (ValueError("synthetic-secret-in-json-error"),
                      RuntimeError("synthetic-secret-in-aws-stderr")):
            output = io.StringIO()
            with patch.object(renderer.os, "geteuid", return_value=0), \
                 patch.object(renderer, "fetch_secret", side_effect=error), \
                 contextlib.redirect_stderr(output):
                self.assertEqual(renderer.main(), 1)
            self.assertNotIn("synthetic-secret", output.getvalue())

    def test_fetch_uses_role_and_fixed_secret(self):
        response = type("Response", (), {"returncode": 0,
            "stdout": json.dumps({"SecretString": json.dumps(self.values)})})()
        with patch.object(renderer.subprocess, "run", return_value=response) as run:
            self.assertEqual(renderer.fetch_secret(), self.values)
        args, kwargs = run.call_args
        self.assertIn("ezil-os/billing-staging/app", args[0])
        self.assertEqual(kwargs["env"]["AWS_SHARED_CREDENTIALS_FILE"], "/dev/null")
        self.assertNotIn("AWS_ACCESS_KEY_ID", kwargs["env"])


PRODUCTION_DB = "postgres://ezil_os_app:synthetic-password-1234@10.63.20.252:5432/postgres?sslmode=require"


class ProductionEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.values = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}
        self.values.update({
            "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work",
            "SUPABASE_DATABASE_URL": PRODUCTION_DB,
            "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic",
            "STRIPE_SECRET": "sk_live_synthetic",
        })

    def assertRefused(self, values, message, environment="production"):
        with self.assertRaisesRegex(renderer.RenderError, message):
            renderer.validate(values, environment)

    def test_production_accepts_the_pinned_shape(self):
        self.assertEqual(renderer.validate(dict(self.values), "production"), self.values)
        renderer.validate({**self.values, "STRIPE_SECRET": "rk_live_synthetic",
                           "SUPABASE_DATABASE_URL": PRODUCTION_DB.replace("postgres://", "postgresql://")}, "production")

    def test_production_accepts_native_lifecycle_deployments_without_weakening_its_pins(self):
        key = renderer.LIFECYCLE_DEPLOYMENTS_KEY
        deployments = {"ap-south-1": {"releases": []}}
        raw = json.dumps(deployments, separators=(",", ":"))
        self.assertEqual(renderer.validate({**self.values, key: deployments}, "production"),
                         {**self.values, key: raw})
        self.assertRefused({**self.values, key: {"ap-south-1": {"origin": renderer.STAGING_FUNDING_URL}}},
                           "Production refuses staging")

    def test_production_pins_api_url(self):
        for url in ("https://13-206-183-230.sslip.io", "https://db.ezil.work/", "http://db.ezil.work"):
            with self.subTest(url=url):
                # The sslip.io host is refused earlier, as a non-production host.
                self.assertRefused({**self.values, "NEXT_PUBLIC_SUPABASE_URL": url},
                                   "NEXT_PUBLIC_SUPABASE_URL must be|Production refuses staging")

    def test_production_pins_private_database_with_tls(self):
        for url in (PRODUCTION_DB.replace("?sslmode=require", ""),
                    PRODUCTION_DB.replace("sslmode=require", "sslmode=disable"),
                    PRODUCTION_DB + "&host=127.0.0.1",
                    PRODUCTION_DB.replace("10.63.20.252:5432", "10.63.20.252:6543"),
                    PRODUCTION_DB.replace("10.63.20.252:5432", "10.63.20.252"),
                    PRODUCTION_DB.replace("10.63.20.252", "10.63.20.25"),
                    PRODUCTION_DB.replace("/postgres?", "?"),
                    PRODUCTION_DB.replace("postgres://", "mysql://"),
                    "postgres://u:p@10.63.20.252:notaport/postgres?sslmode=require"):
            with self.subTest(url=url):
                self.assertRefused({**self.values, "SUPABASE_DATABASE_URL": url}, "SUPABASE_DATABASE_URL must be")

    def test_production_requires_live_stripe(self):
        self.assertRefused({**self.values, "STRIPE_PUBLISHABLE_KEY": "pk_test_synthetic"}, "live-mode")
        self.assertRefused({**self.values, "STRIPE_SECRET": "sk_test_synthetic"}, "live-mode")

    def test_production_refuses_staging_and_preview_values(self):
        for key, value in (("SUPABASE_DATABASE_URL", "postgres://u:p@10.61.20.35:5432/postgres?sslmode=require"),
                           ("NEXT_PUBLIC_SUPABASE_URL", "https://13-203-99-168.sslip.io"),
                           ("EZIL_AWS_ENROLL_URL", "https://os-staging.ezil.work/api/compute/aws/enroll")):
            with self.subTest(key=key):
                self.assertRefused({**self.values, key: value}, "Production refuses staging")

    def test_production_refuses_any_staging_or_sslip_host(self):
        for key, value in (("BILLING_FUNDING_URL", "https://ai-staging.ezil.work"),
                           ("CLOUDFLARE_GUACAMOLE_WORKER_URL", "https://api-desktop-staging.ezil.work"),
                           ("EZIL_AWS_ENROLL_URL", "https://db-preview.ezil.work/x"),
                           ("EZIL_AWS_BROWSER_ZONE", "13-206-183-230.sslip.io")):
            with self.subTest(key=key):
                self.assertRefused({**self.values, key: value}, "Production refuses staging")

    def test_production_pins_funding_url(self):
        renderer.validate({**self.values, "BILLING_FUNDING_URL": "https://ai.ezil.work"}, "production")
        self.assertRefused({**self.values, "BILLING_FUNDING_URL": "https://ai.ezil.work/"}, "BILLING_FUNDING_URL must be")

    def test_staging_pins_funding_url(self):
        staging = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}
        renderer.validate({**staging, "BILLING_FUNDING_URL": "https://ai-staging.ezil.work"})
        self.assertRefused({**staging, "BILLING_FUNDING_URL": "https://ai.ezil.work"}, "Staging BILLING_FUNDING_URL", "staging")

    def test_staging_refuses_production_values(self):
        staging = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}
        renderer.validate(dict(staging))  # Positive control: the staging shape is unchanged.
        renderer.validate({**staging, "STRIPE_SECRET": "sk_test_synthetic", "STRIPE_PUBLISHABLE_KEY": "pk_test_synthetic"})
        for key, value in (("NEXT_PUBLIC_SUPABASE_URL", "https://db.ezil.work"), ("SUPABASE_DATABASE_URL", PRODUCTION_DB)):
            with self.subTest(key=key):
                self.assertRefused({**staging, key: value}, "Staging refuses production", "staging")
        for key, value in (("STRIPE_SECRET", "sk_live_synthetic"), ("STRIPE_SECRET", "rk_live_synthetic"),
                           ("STRIPE_PUBLISHABLE_KEY", "pk_live_synthetic")):
            with self.subTest(key=key, value=value):
                self.assertRefused({**staging, key: value}, "Staging refuses Stripe live", "staging")
        # The production shape is refused by the default (staging) validation too.
        self.assertRefused(dict(self.values), "Staging refuses", "staging")

    def test_main_selects_secret_and_directory_per_environment(self):
        for argv, secret, directory, environment in (
                ([], "ezil-os/billing-staging/app", "/etc/ezil-os-staging", "staging"),
                (["staging"], "ezil-os/billing-staging/app", "/etc/ezil-os-staging", "staging"),
                (["production"], "ezil-os/production/app", "/etc/ezil-os-production", "production")):
            with self.subTest(argv=argv), patch.object(renderer.os, "geteuid", return_value=0), \
                 patch.object(renderer, "fetch_secret", return_value=self.values) as fetch, \
                 patch.object(renderer, "render") as render:
                self.assertEqual(renderer.main(argv), 0)
                fetch.assert_called_once_with(secret)
                render.assert_called_once_with(self.values, Path(directory), environment)
        for argv in (["prod"], ["production", "extra"], ["Production"]):
            output = io.StringIO()
            with self.subTest(argv=argv), patch.object(renderer, "fetch_secret") as fetch, \
                 contextlib.redirect_stderr(output):
                self.assertEqual(renderer.main(argv), 1)
                fetch.assert_not_called()

    def test_fetch_uses_production_secret(self):
        response = type("Response", (), {"returncode": 0,
            "stdout": json.dumps({"SecretString": json.dumps(self.values)})})()
        with patch.object(renderer.subprocess, "run", return_value=response) as run:
            self.assertEqual(renderer.fetch_secret("ezil-os/production/app"), self.values)
        self.assertIn("ezil-os/production/app", run.call_args[0][0])
        self.assertNotIn("ezil-os/billing-staging/app", run.call_args[0][0])

    def test_production_write_prints_names_only(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            output = io.StringIO()
            with contextlib.ExitStack() as stack:
                if os.geteuid() != 0:
                    stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                    stack.enter_context(patch.object(renderer.os, "chown"))
                    stack.enter_context(patch.object(renderer.os, "fchown"))
                with contextlib.redirect_stdout(output):
                    renderer.render(self.values, Path(temporary), "production")
            self.assertEqual(output.getvalue().splitlines(), sorted(self.values))
            self.assertNotIn("synthetic-password", output.getvalue())
            with self.assertRaises(renderer.RenderError):
                renderer.render(self.values, Path(temporary), "staging")


def b64url(number):
    return base64.urlsafe_b64encode(number.to_bytes(32, "big")).rstrip(b"=").decode()


# The published P-256 base point: a public constant, never live key material.
P256_G = {"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": "synthetic-kid",
          "x": b64url(0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296),
          "y": b64url(0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5)}
DELEGATION_GATE = "EZIL_DELEGATED_COMPUTER_READS"
DELEGATION_NAMES = (DELEGATION_GATE, "EZIL_DELEGATION_ISSUER", "EZIL_DELEGATION_AUDIENCE",
                    "EZIL_DELEGATION_PUBLIC_JWKS", "EZIL_DELEGATION_CLIENT_IDS")


def delegation(keys=(P256_G,), **overrides):
    values = {DELEGATION_GATE: "enabled", "EZIL_DELEGATION_ISSUER": "https://mcp.example.invalid",
              "EZIL_DELEGATION_AUDIENCE": "https://os-prod.ezil.work",
              "EZIL_DELEGATION_PUBLIC_JWKS": json.dumps({"keys": list(keys)}, separators=(",", ":")),
              "EZIL_DELEGATION_CLIENT_IDS": "synthetic-client-a, synthetic-client-b"}
    values.update(overrides)
    return {name: value for name, value in values.items() if value is not None}


class DelegationEnvironmentTests(unittest.TestCase):
    """Config for the receiver in app/src/server/api/delegation-core.ts; its rejections fail rendering here."""

    def setUp(self):
        self.staging = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}
        self.production = {**self.staging, "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work",
                           "SUPABASE_DATABASE_URL": PRODUCTION_DB, "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic",
                           "STRIPE_SECRET": "sk_live_synthetic"}

    def refused(self, extra, environment="production"):
        base = self.production if environment == "production" else self.staging
        with self.assertRaises(renderer.RenderError):
            renderer.validate({**base, **extra}, environment)

    def test_names_are_optional_and_absence_changes_nothing(self):
        self.assertTrue(set(DELEGATION_NAMES) <= renderer.OPTIONAL)
        self.assertFalse(set(DELEGATION_NAMES) & renderer.REQUIRED)
        for base, environment in ((self.staging, "staging"), (self.production, "production")):
            self.assertEqual(renderer.validate(dict(base), environment), base)

    def test_onboarding_is_separately_stage_gated_by_complete_canonical_delegation_pins(self):
        key = "EZIL_DELEGATED_ONBOARDING"
        complete = delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                              EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work")
        self.assertNotIn(key, renderer.validate(self.staging))
        renderer.validate({**self.staging, key: "disabled"})
        renderer.validate({**self.staging, **complete, key: "enabled"})
        self.refused({key: "enabled"}, "staging")
        self.refused({**complete, key: "true"}, "staging")
        self.refused({**complete, key: "enabled", "EZIL_DELEGATION_ISSUER": "https://other.example.invalid"}, "staging")
        self.refused({key: "disabled"}, "production")

    def test_mcp_identity_client_requires_staging_onboarding_and_one_pinned_auth0_audience(self):
        key = "EZIL_MCP_IDENTITY_BOOTSTRAP_AUTH0_CLIENT_ID"
        client = "Synthetic_Auth0-Client"
        stage = delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                           EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work")
        enabled = {**stage, renderer.STAGING_ONBOARDING: "enabled"}
        self.assertNotIn(key, renderer.validate({**self.staging, **enabled}))
        self.assertEqual(renderer.validate({**self.staging, **enabled, key: client})[key], client)
        self.refused({key: client}, "production")
        self.refused({**stage, key: client}, "staging")
        self.refused({**stage, renderer.STAGING_ONBOARDING: "disabled", key: client}, "staging")
        self.refused({**enabled, key: client, "EZIL_DELEGATION_ISSUER": "https://other.example.invalid"}, "staging")
        for invalid in ("short", "*", "a" * 129, "two,client-identifiers", "https://other.example.invalid"):
            with self.subTest(audience=invalid):
                self.refused({**enabled, key: invalid}, "staging")

    def test_universe_profile_tools_are_staging_only_and_need_both_public_pins(self):
        gate, jwks, audience = (renderer.STAGING_UNIVERSE_PROFILE, renderer.STAGING_UNIVERSE_PRESENTER_JWKS,
                                renderer.STAGING_UNIVERSE_ID_AUDIENCE)
        stage = delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                           EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work")
        pins = {jwks: json.dumps({"keys": [P256_G]}, separators=(",", ":")), audience: "Synthetic_Universe-Client"}
        self.assertNotIn(gate, renderer.validate({**self.staging, **stage}))
        renderer.validate({**self.staging, **stage, **pins, gate: "enabled"})
        renderer.validate({**self.staging, **stage, **pins, gate: "disabled"})
        self.refused({**pins, gate: "enabled"}, "production")
        self.refused({**stage, gate: "enabled"}, "staging")
        self.refused({**stage, **pins, gate: "true"}, "staging")
        self.refused({**stage, jwks: pins[jwks], gate: "enabled"}, "staging")
        self.refused({**stage, **pins, gate: "enabled", "EZIL_DELEGATION_AUDIENCE": "https://other.example.invalid"}, "staging")
        self.refused({**stage, **pins, jwks: json.dumps({"keys": [{**P256_G, "d": P256_G["x"]}]})}, "staging")
        for invalid in ("short", "*", "a" * 129, "two,clients"):
            with self.subTest(audience=invalid):
                self.refused({**stage, **pins, audience: invalid}, "staging")

    def test_editor_switches_are_default_off_and_staging_only(self):
        first, second, controls = renderer.STAGING_EDITOR_SWITCHES
        origins = delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                             EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work",
                             EZIL_DELEGATED_COMPUTER_READS=None)
        for extra in ({first: "enabled"}, {second: "enabled"}, {controls: "enabled"}, {first: "true"},
                      {first: "enabled", second: "enabled"},
                      {**origins, first: "enabled", second: "enabled", "EZIL_DELEGATION_ISSUER": "https://other.example.invalid"}):
            with self.subTest(extra=sorted(extra)):
                self.refused(extra, "staging")
        self.refused({first: "disabled"}, "production")
        base = {**self.staging, **origins, first: "enabled", second: "enabled"}
        self.assertEqual(renderer.validate(base, "staging"), base)
        extended = {**base, controls: "enabled"}
        self.assertEqual(renderer.validate(extended, "staging"), extended)
        defaults = {**self.staging, first: "disabled", second: "disabled", controls: "disabled"}
        self.assertEqual(renderer.validate(defaults, "staging"), defaults)

    def test_complete_set_is_accepted_in_production_with_either_origin(self):
        for audience in renderer.PRODUCTION_OS_ORIGINS:
            values = {**self.production, **delegation(EZIL_DELEGATION_AUDIENCE=audience)}
            self.assertEqual(renderer.validate(dict(values), "production"), values)
        two = delegation(keys=(P256_G, {**P256_G, "kid": "rotated"}))
        renderer.validate({**self.production, **two}, "production")
        bare = {key: value for key, value in P256_G.items() if key not in ("alg", "use")}
        renderer.validate({**self.production, **delegation(keys=(bare,))}, "production")

    def test_gate_is_exact_and_never_enabled_by_omission(self):
        renderer.validate({**self.production, **delegation(**{DELEGATION_GATE: "disabled"})}, "production")
        renderer.validate({**self.production, **delegation(**{DELEGATION_GATE: None})}, "production")
        renderer.validate({**self.production, DELEGATION_GATE: "disabled"}, "production")
        for gate in ("true", "1", "Enabled", "ENABLED", "on", "yes", "enabled "):
            with self.subTest(gate=gate):
                self.refused(delegation(**{DELEGATION_GATE: gate}))
        self.refused({DELEGATION_GATE: "enabled"})

    def test_pins_are_all_or_nothing(self):
        for name in DELEGATION_NAMES[1:]:
            with self.subTest(missing=name):
                self.refused(delegation(**{name: None}))
                self.refused(delegation(**{name: None, DELEGATION_GATE: "disabled"}))

    def test_issuer_and_audience_are_one_bare_https_origin_each(self):
        for key in ("EZIL_DELEGATION_ISSUER", "EZIL_DELEGATION_AUDIENCE"):
            for bad in ("http://mcp.example.invalid", "https://mcp.example.invalid/", "https://mcp.example.invalid/x",
                        "https://mcp.example.invalid?x=1", "https://mcp.example.invalid#x", "https://Mcp.example.invalid",
                        "https://u:p@mcp.example.invalid", "https://mcp.example.invalid:443", "https://mcp.example.invalid:0",
                        "https://mcp.example.invalid:99999", "https://a.invalid,https://b.invalid", "https://a.invalid https://b.invalid",
                        "https://bad_host.invalid", "https://.invalid", "https://a..invalid", "mcp.example.invalid", "*"):
                with self.subTest(key=key, bad=bad):
                    self.refused(delegation(**{key: bad}))
        renderer.validate({**self.production, **delegation(EZIL_DELEGATION_ISSUER="https://mcp.example.invalid:8443")}, "production")
        self.refused(delegation(EZIL_DELEGATION_ISSUER="https://os-prod.ezil.work"))

    def test_client_ids_are_explicit(self):
        for bad in (" , ", "*", "synthetic-a *", "x" * 513):
            with self.subTest(bad=bad):
                self.refused(delegation(EZIL_DELEGATION_CLIENT_IDS=bad))
        renderer.validate({**self.production, **delegation(EZIL_DELEGATION_CLIENT_IDS="x" * 512)}, "production")

    def test_jwks_is_strict_and_public_only(self):
        jwks = lambda *keys, **top: json.dumps({"keys": list(keys), **top})
        bad = {
            "not JSON": "keys", "NaN": '{"keys":[NaN]}', "array": "[]", "no keys": jwks(), "four keys": jwks(
                *({**P256_G, "kid": f"k{n}"} for n in range(4))),
            "extra top member": jwks(P256_G, jku="https://x.invalid"), "keys not a list": '{"keys":{}}',
            "private member": jwks({**P256_G, "d": "A" * 43}), "extra member": jwks({**P256_G, "x5u": "https://x.invalid"}),
            "key not object": jwks("k"), "wrong kty": jwks({**P256_G, "kty": "OKP"}), "wrong crv": jwks({**P256_G, "crv": "P-384"}),
            "wrong alg": jwks({**P256_G, "alg": "RS256"}), "null alg": jwks({**P256_G, "alg": None}),
            "wrong use": jwks({**P256_G, "use": "enc"}), "no kid": jwks({k: v for k, v in P256_G.items() if k != "kid"}),
            "empty kid": jwks({**P256_G, "kid": ""}), "long kid": jwks({**P256_G, "kid": "k" * 129}),
            "numeric kid": jwks({**P256_G, "kid": 1}), "duplicate kid": jwks(P256_G, P256_G),
            "duplicate member": '{"keys":[%s],"keys":[%s]}' % (json.dumps(P256_G), json.dumps(P256_G)),
            "padded x": jwks({**P256_G, "x": P256_G["x"] + "="}), "short y": jwks({**P256_G, "y": P256_G["y"][:-1]}),
            "standard base64 x": jwks({**P256_G, "x": P256_G["x"][:-1] + "+"}),
            "non canonical x": jwks({**P256_G, "x": P256_G["x"][:-1] + "B"}), "missing y": jwks(
                {k: v for k, v in P256_G.items() if k != "y"}), "x not string": jwks({**P256_G, "x": 1}),
            "off curve": jwks({**P256_G, "y": b64url(2)}), "x out of range": jwks({**P256_G, "x": b64url(2**256 - 1)}),
        }
        for name, raw in bad.items():
            with self.subTest(name=name):
                self.refused(delegation(EZIL_DELEGATION_PUBLIC_JWKS=raw))
        self.refused(delegation(EZIL_DELEGATION_PUBLIC_JWKS="[" * 100000))

    def test_errors_do_not_echo_values(self):
        marker = "synthetic-secret-in-config"
        # Any plain string is a valid client ID, so the client list is exercised with a wildcard instead.
        for key, value in [(name, marker) for name in DELEGATION_NAMES[:-1]] + [
                ("EZIL_DELEGATION_CLIENT_IDS", marker + " *")]:
            with self.subTest(key=key):
                with self.assertRaises(renderer.RenderError) as caught:
                    renderer.validate({**self.production, **delegation(**{key: value})}, "production")
                self.assertNotIn(marker, str(caught.exception))

    def test_environments_stay_separate(self):
        staging_values = delegation(EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work")
        renderer.validate({**self.staging, **staging_values}, "staging")
        self.refused(staging_values)  # Production refuses a staging audience (and any staging host).
        for audience in renderer.PRODUCTION_OS_ORIGINS:
            self.refused(delegation(EZIL_DELEGATION_AUDIENCE=audience), "staging")
        self.refused(delegation(EZIL_DELEGATION_AUDIENCE="https://os.ezil.org"))
        self.refused(delegation(EZIL_DELEGATION_ISSUER="https://mcp.13-203-99-168.sslip.io"))
        self.refused(delegation(EZIL_DELEGATION_CLIENT_IDS="https://ai-staging.ezil.work"))
        # Disabled does not bypass the check: a leftover wrong-environment pin still fails closed.
        self.refused(delegation(EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work", **{DELEGATION_GATE: "disabled"}))

    def test_preview_token_v2_requires_exact_staging_switch_and_worker(self):
        flag = {renderer.STAGING_PREVIEW_TOKEN_V2: "1"}
        worker_key = "CLOUDFLARE_GUACAMOLE_WORKER_URL"
        worker_url = "https://api-desktop-staging.ezil.work"
        stage = {**self.staging, worker_key: worker_url, **flag}
        self.assertEqual(renderer.validate(stage, "staging"), stage)
        self.refused(flag, "staging")
        for value in ("0", "enabled", "true", " 1", "1 "):
            self.refused({worker_key: worker_url, renderer.STAGING_PREVIEW_TOKEN_V2: value}, "staging")
        for url in ("https://api-desktop.ezil.work", worker_url + "/path", worker_url + ".example",
                    worker_url + "/", "http://api-desktop-staging.ezil.work"):
            self.refused({worker_key: url, **flag}, "staging")
        self.refused(flag, "production")
        self.refused({worker_key: worker_url, **flag}, "production")

    def test_browser_observe_gate_is_staging_only(self):
        gate = {renderer.STAGING_BROWSER_OBSERVE: "enabled"}
        pins = delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                            EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work")
        worker = {
            "CLOUDFLARE_GUACAMOLE_WORKER_URL": "https://api-desktop-staging.ezil.work",
            "CLOUDFLARE_GUACAMOLE_HMAC_SECRET": "synthetic-worker-key",
        }
        renderer.validate({**self.staging, **pins, **worker, **gate}, "staging")
        self.refused({**worker, **gate}, "staging")
        self.refused({**pins, **gate}, "staging")
        self.refused({**worker, **pins, **gate}, "production")
        self.refused({**worker, **pins, **gate, "EZIL_DELEGATION_ISSUER": "https://other.example.invalid"}, "staging")

    def test_browser_open_gate_requires_staging_pins_and_exact_origins(self):
        gate = {renderer.STAGING_BROWSER_OPEN: "enabled"}
        stage = {
            **delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                            EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work"),
            "CLOUDFLARE_GUACAMOLE_WORKER_URL": "https://api-desktop-staging.ezil.work",
            "CLOUDFLARE_GUACAMOLE_HMAC_SECRET": "synthetic-worker-key",
        }
        origins = {renderer.STAGING_BROWSER_ORIGINS: "https://fixture.example,http://127.0.0.1:4173"}
        renderer.validate({**self.staging, **stage, **gate, **origins}, "staging")
        self.refused({**stage, **gate}, "staging")
        self.refused({**stage, **gate, **origins}, "production")
        self.refused({**stage, **gate, **origins, "EZIL_DELEGATION_ISSUER": "https://other.example.invalid"}, "staging")
        for refused in ("https://fixture.example/path", "https://127.0.0.1:9223", "http://localhost:4173", "http://127.0.0.1:9223", ","):
            self.refused({**stage, **gate, renderer.STAGING_BROWSER_ORIGINS: refused}, "staging")

    def test_browser_tools_are_staging_only_listed_computers_on_the_stage_worker_and_universe_staging(self):
        computer = "22222222-2222-4222-8222-222222222222"
        gate = {renderer.STAGING_SHELL_BROWSER_TOOLS: "enabled", renderer.STAGING_SHELL_BROWSER_TOOLS_COMPUTERS: computer}
        stage = {
            "CLOUDFLARE_GUACAMOLE_WORKER_URL": "https://api-desktop-staging.ezil.work",
            "CLOUDFLARE_GUACAMOLE_HMAC_SECRET": "synthetic-worker-key",
            renderer.STAGING_BROWSER_ORIGINS: "https://universe-staging.ezil.work",
        }
        self.assertEqual(renderer.validate({**self.staging, **stage, **gate}, "staging"), {**self.staging, **stage, **gate})
        renderer.validate({**self.staging, **stage, renderer.STAGING_SHELL_BROWSER_TOOLS: "disabled"}, "staging")
        self.refused({**stage, **gate}, "production")
        for value in ("true", "1", "Enabled"):
            self.refused({**stage, **gate, renderer.STAGING_SHELL_BROWSER_TOOLS: value}, "staging")
        for listed in ("ABCDEF22-2222-4222-8222-222222222222", computer + "," + computer, computer + ",", "not-a-computer",
                       ",".join(f"{n:08x}-2222-4222-8222-222222222222" for n in range(11))):
            self.refused({**stage, **gate, renderer.STAGING_SHELL_BROWSER_TOOLS_COMPUTERS: listed}, "staging")
        self.refused({**stage, renderer.STAGING_SHELL_BROWSER_TOOLS: "enabled"}, "staging")
        self.refused({**stage, **gate, "CLOUDFLARE_GUACAMOLE_WORKER_URL": "https://api-desktop.ezil.work"}, "staging")
        if "CLOUDFLARE_GUACAMOLE_HMAC_SECRET" not in renderer.REQUIRED:
            without_secret = {k: v for k, v in stage.items() if k != "CLOUDFLARE_GUACAMOLE_HMAC_SECRET"}
            self.refused({**without_secret, **gate}, "staging")
        self.refused({**stage, **gate, renderer.STAGING_BROWSER_ORIGINS: "https://fixture.example"}, "staging")

    def test_browser_and_editor_each_require_an_explicit_staging_switch(self):
        stage = {**self.staging, **delegation(EZIL_DELEGATION_ISSUER="https://connect-staging.ezil.work",
                                              EZIL_DELEGATION_AUDIENCE="https://os-staging.ezil.work")}
        self.assertEqual(renderer.validate(stage, "staging"), stage)
        combined = {**stage, "CLOUDFLARE_GUACAMOLE_WORKER_URL": "https://api-desktop-staging.ezil.work",
                    "CLOUDFLARE_GUACAMOLE_HMAC_SECRET": "synthetic-worker-key",
                    **dict.fromkeys(renderer.STAGING_EDITOR_SWITCHES, "enabled"),
                    renderer.STAGING_BROWSER_OPEN: "enabled", renderer.STAGING_BROWSER_ORIGINS: "https://fixture.example"}
        self.assertEqual(renderer.validate(combined, "staging"), combined)
        self.assertNotIn(renderer.STAGING_BROWSER_OBSERVE, combined)

    def test_nearby_or_private_names_remain_refused(self):
        for key in ("EZIL_DELEGATION_PRIVATE_JWKS", "EZIL_DELEGATION_PRIVATE_KEY", "EZIL_DELEGATION_SIGNING_KEY",
                    "EZIL_DELEGATION_JWKS", "EZIL_DELEGATION_PUBLIC_JWKS_URL", "EZIL_DELEGATED_COMPUTER_WRITES",
                    "EZIL_DELEGATION_CLIENT_ID", "EZIL_DELEGATION_SECRET"):
            with self.subTest(key=key):
                self.refused({key: "synthetic"})

    def test_render_forwards_verbatim_prints_names_only_and_keeps_cron_unchanged(self):
        values = {**self.production, **delegation(EZIL_DELEGATION_CLIENT_IDS="synthetic-${NO_EXPAND}-#-client")}
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            output = io.StringIO()
            with contextlib.ExitStack() as stack:
                if os.geteuid() != 0:
                    stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                    stack.enter_context(patch.object(renderer.os, "chown"))
                    stack.enter_context(patch.object(renderer.os, "fchown"))
                with contextlib.redirect_stdout(output):
                    renderer.render(values, Path(temporary), "production")
            rendered = dict(line.split("=", 1) for line in (Path(temporary) / "app.env").read_text().splitlines())
            cron = (Path(temporary) / "cron.env").read_text()
        self.assertEqual(rendered, values)
        self.assertEqual(output.getvalue().splitlines(), sorted(values))
        for name in ("EZIL_DELEGATION_PUBLIC_JWKS", "EZIL_DELEGATION_CLIENT_IDS", "EZIL_DELEGATION_ISSUER"):
            self.assertNotIn(values[name], output.getvalue())
        self.assertNotIn("DELEGAT", cron)
        self.assertEqual(rendered[DELEGATION_GATE], "enabled")


class StagingPublicProfileTests(unittest.TestCase):
    """The pinned staging public profile: off by default, staging only, identical-or-refused, exact migration and inverse."""

    GATE = "EZIL_STAGING_PUBLIC_PROFILE"
    MOVED = ("EZIL_DELEGATION_PUBLIC_JWKS", "EZIL_UNIVERSE_PRESENTER_JWKS")

    def setUp(self):
        profile = renderer.STAGING_PUBLIC_PROFILE
        # Today's staging shape: both JWKS in the secret (the profile holds their exact bytes), consent on, no Claude pair.
        self.v0 = {**{key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED},
                   DELEGATION_GATE: "enabled", "EZIL_DELEGATION_ISSUER": "https://connect-staging.ezil.work",
                   "EZIL_DELEGATION_AUDIENCE": "https://os-staging.ezil.work",
                   "EZIL_DELEGATION_PUBLIC_JWKS": profile["EZIL_DELEGATION_PUBLIC_JWKS"],
                   "EZIL_DELEGATION_CLIENT_IDS": "synthetic-client-a",
                   "EZIL_UNIVERSE_PRESENTER_JWKS": profile["EZIL_UNIVERSE_PRESENTER_JWKS"],
                   "EZIL_UNIVERSE_ID_TOKEN_AUDIENCE": "synthetic-audience-1234",
                   "EZIL_OAUTH_CONSENT_ENABLED": "true",
                   "EZIL_OAUTH_CONSENT_CLIENT_ID": "6f1d3a52-9b0e-4c1d-8a7b-000000000001",
                   "EZIL_OAUTH_CONSENT_REDIRECT_URI": "https://chat.ezil.work/auth/callback"}
        self.production = {**{key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED},
                           "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work", "SUPABASE_DATABASE_URL": PRODUCTION_DB,
                           "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic", "STRIPE_SECRET": "sk_live_synthetic"}

    def rendered(self, values, environment="staging"):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, contextlib.ExitStack() as stack:
            if os.geteuid() != 0:
                stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                stack.enter_context(patch.object(renderer.os, "chown"))
                stack.enter_context(patch.object(renderer.os, "fchown"))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            renderer.render(values, Path(temporary), environment)
            return tuple((Path(temporary) / name).read_bytes() for name in ("app.env", "cron.env"))

    def test_the_pin_covers_exactly_the_public_pair_and_both_public_jwks(self):
        profile = renderer.STAGING_PUBLIC_PROFILE
        self.assertEqual(set(profile), {*renderer.STAGING_CLAUDE_PANEL_MODELS, *self.MOVED})
        self.assertEqual({k: profile[k] for k in renderer.STAGING_CLAUDE_PANEL_MODELS}, renderer.STAGING_CLAUDE_PANEL_MODELS)
        for key in self.MOVED:
            renderer.delegation_jwks(profile[key])  # public members only, on P-256
        self.assertEqual(renderer.staging_public_profile_digest(), renderer.STAGING_PUBLIC_PROFILE_SHA256)
        self.assertRegex(renderer.STAGING_PUBLIC_PROFILE_SHA256, r"^[0-9a-f]{64}$")

    def test_off_by_default_nothing_is_synthesized(self):
        self.assertEqual(renderer.validate(dict(self.v0), "staging"), self.v0)
        app, _ = self.rendered(self.v0)
        self.assertNotIn(b"EZIL_CLAUDE_PANEL", app)
        self.assertNotIn(self.GATE.encode(), app)

    def test_migration_renders_the_same_app_env_plus_only_the_claude_pair(self):
        v1 = renderer.staging_public_profile_migrate(dict(self.v0))
        self.assertEqual(set(v1), set(self.v0) - set(self.MOVED) | {self.GATE})
        self.assertEqual(v1[self.GATE], "enabled")
        before = dict(line.split("=", 1) for line in self.rendered(self.v0)[0].decode().splitlines())
        after = dict(line.split("=", 1) for line in self.rendered(v1)[0].decode().splitlines())
        self.assertEqual(after, {**before, **renderer.STAGING_CLAUDE_PANEL_MODELS})
        self.assertEqual(self.rendered(v1)[1], self.rendered(self.v0)[1])
        compact = lambda v: len(json.dumps(v, separators=(",", ":")).encode())
        saved = sum(compact({k: self.v0[k]}) - 1 for k in self.MOVED)  # each moved pair and its comma
        self.assertEqual(compact(v1) - compact(self.v0), len(f',"{self.GATE}":"enabled"') - saved)

    def test_the_inverse_restores_the_exact_prior_secret(self):
        v1 = renderer.staging_public_profile_migrate(dict(self.v0))
        self.assertEqual(renderer.staging_public_profile_restore(v1), self.v0)
        self.assertEqual(self.rendered(renderer.staging_public_profile_restore(v1)), self.rendered(self.v0))
        with self.assertRaisesRegex(renderer.RenderError, "already enabled"):
            renderer.staging_public_profile_migrate(v1)
        with self.assertRaisesRegex(renderer.RenderError, "not enabled"):
            renderer.staging_public_profile_restore(dict(self.v0))

    def test_identical_secret_copies_pass_during_migration_and_different_ones_fail(self):
        both = {**self.v0, self.GATE: "enabled"}
        self.assertEqual(self.rendered(both), self.rendered(renderer.staging_public_profile_migrate(dict(self.v0))))
        other = json.dumps({"keys": [P256_G]}, separators=(",", ":"))
        for key in self.MOVED:
            with self.subTest(key=key):
                with self.assertRaisesRegex(renderer.RenderError, "disagree"):
                    renderer.validate({**both, key: other}, "staging")
                with self.assertRaisesRegex(renderer.RenderError, "disagree"):
                    renderer.staging_public_profile_migrate({**self.v0, key: other})
        with self.assertRaisesRegex(renderer.RenderError, "disagree"):
            renderer.validate({**both, "EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-sonnet-5-5"}, "staging")

    def test_jwks_variant_compacts_the_secret_and_renders_the_prior_files_byte_for_byte(self):
        v1 = renderer.staging_public_profile_migrate(dict(self.v0), "jwks")
        self.assertEqual(set(v1), set(self.v0) - set(self.MOVED) | {self.GATE})
        self.assertEqual(v1[self.GATE], "jwks")
        # Nothing is added: app.env and cron.env are byte-identical to the uncompacted secret's (no Claude pair).
        self.assertEqual(self.rendered(v1), self.rendered(self.v0))
        self.assertNotIn(b"EZIL_CLAUDE_PANEL", self.rendered(v1)[0])
        compact = lambda v: len(json.dumps(v, separators=(",", ":")).encode())
        saved = sum(compact({k: self.v0[k]}) - 1 for k in self.MOVED)  # each moved pair and its comma
        self.assertEqual(compact(v1) - compact(self.v0), len(f',"{self.GATE}":"jwks"') - saved)
        whole = renderer.staging_public_profile_migrate(dict(self.v0))
        self.assertEqual(compact(whole) - compact(v1), len("enabled") - len("jwks"))
        # The exact inverse, by the same default restore every caller uses.
        self.assertEqual(renderer.staging_public_profile_restore(v1), self.v0)
        self.assertEqual(self.rendered(renderer.staging_public_profile_restore(v1)), self.rendered(self.v0))
        with self.assertRaisesRegex(renderer.RenderError, "already enabled"):
            renderer.staging_public_profile_migrate(v1, "jwks")
        with self.assertRaisesRegex(renderer.RenderError, "already enabled"):
            renderer.staging_public_profile_migrate(v1)
        with self.assertRaisesRegex(renderer.RenderError, "does not carry"):
            renderer.staging_public_profile_restore(v1, ("EZIL_CLAUDE_PANEL_FOREGROUND_MODEL",))

    def test_jwks_variant_keeps_browser_controls_retained_reopen_and_consent(self):
        allowance = json.dumps({"schemaVersion": 1, "ownerUserId": "abcdef33-3333-4333-8333-333333333333",
                                "computerId": "abcdef44-4444-4444-8444-444444444444"}, separators=(",", ":"))
        v0 = {**self.v0, "EZIL_AWS_ENROLL_URL": "https://os-staging.ezil.work/api/compute/aws/enroll",
              "EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE": allowance,
              "CLOUDFLARE_GUACAMOLE_WORKER_URL": "https://api-desktop-staging.ezil.work",
              "CLOUDFLARE_GUACAMOLE_HMAC_SECRET": "synthetic-worker-key",
              "EZIL_BROWSER_TEST_ALLOWED_ORIGINS": "https://universe-staging.ezil.work",
              "EZIL_SHELL_BROWSER_TOOLS": "enabled", "EZIL_SHELL_BROWSER_TOOLS_COMPUTERS": "abcdef44-4444-4444-8444-444444444444"}
        v1 = renderer.staging_public_profile_migrate(dict(v0), "jwks")
        self.assertEqual(self.rendered(v1), self.rendered(v0))
        app = dict(line.split("=", 1) for line in self.rendered(v1)[0].decode().splitlines())
        for key in ("EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE", "EZIL_SHELL_BROWSER_TOOLS", "EZIL_SHELL_BROWSER_TOOLS_COMPUTERS",
                    "EZIL_OAUTH_CONSENT_ENABLED", "EZIL_OAUTH_CONSENT_CLIENT_ID", "EZIL_OAUTH_CONSENT_REDIRECT_URI", *self.MOVED):
            self.assertEqual(app[key], v0[key], key)
        self.assertEqual(renderer.staging_public_profile_restore(v1), v0)

    def test_jwks_variant_is_staging_only_exact_and_refuses_a_different_copy(self):
        for value in ("JWKS", "jwks ", " jwks", "jwks,enabled", "both", "claude", "true", ""):
            with self.subTest(value=value), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.v0, self.GATE: value}, "staging")
        for variant in ("JWKS", "both", "", None):
            with self.subTest(variant=variant), self.assertRaisesRegex(renderer.RenderError, "Unknown public profile variant"):
                renderer.staging_public_profile_migrate(dict(self.v0), variant)
        with self.assertRaisesRegex(renderer.RenderError, "staging-only"):
            renderer.validate({**self.production, self.GATE: "jwks"}, "production")
        both = {**self.v0, self.GATE: "jwks"}
        self.assertEqual(self.rendered(both), self.rendered(renderer.staging_public_profile_migrate(dict(self.v0), "jwks")))
        other = json.dumps({"keys": [P256_G]}, separators=(",", ":"))
        for key in self.MOVED:
            with self.subTest(key=key):
                with self.assertRaisesRegex(renderer.RenderError, "disagree"):
                    renderer.validate({**both, key: other}, "staging")
                with self.assertRaisesRegex(renderer.RenderError, "disagree"):
                    renderer.staging_public_profile_migrate({**self.v0, key: other}, "jwks")
        with patch.object(renderer, "STAGING_PUBLIC_PROFILE", {**renderer.STAGING_PUBLIC_PROFILE, "EZIL_CLAUDE_PANEL_SMALL_MODEL": "x"}), \
                self.assertRaisesRegex(renderer.RenderError, "pin"):
            renderer.validate(both, "staging")

    def test_the_gate_is_exact_and_staging_only(self):
        for value in ("true", "Enabled", "disabled", "", " enabled"):
            with self.subTest(value=value), self.assertRaises(renderer.RenderError):
                renderer.validate({**self.v0, self.GATE: value}, "staging")
        with self.assertRaisesRegex(renderer.RenderError, "staging-only"):
            renderer.validate({**self.production, self.GATE: "enabled"}, "production")

    def test_a_profile_that_no_longer_matches_its_pin_is_refused(self):
        changed = {**renderer.STAGING_PUBLIC_PROFILE, "EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-haiku-9-9"}
        with patch.object(renderer, "STAGING_PUBLIC_PROFILE", changed), \
                self.assertRaisesRegex(renderer.RenderError, "pin"):
            renderer.validate({**self.v0, self.GATE: "enabled"}, "staging")

    def test_production_output_is_byte_identical_without_the_profile_code(self):
        with_profile = self.rendered(self.production, "production")
        with patch.object(renderer, "with_staging_public_profile", lambda values, environment: values):
            self.assertEqual(self.rendered(self.production, "production"), with_profile)
        self.assertNotIn(b"EZIL_CLAUDE_PANEL", with_profile[0])


# Release registry at-rest codec (deploy/aws/mum/REGISTRY-CODEC.md): the shared golden fixture, and a synthetic
# registry at the live staging record widths replicated from deploy/aws/mum/tests/registry_fixture.py (render-env.py
# imports nothing from deploy/aws/mum, so neither does its test). Every value is synthetic.
MUM = Path(__file__).resolve().parents[1] / "mum"
CODEC_FIXTURE = json.loads((MUM / "fixtures/registry-codec-compact-1.json").read_text())
SCHEMA_ORDER = tuple(json.loads((MUM / "rebase-source-release.schema.json").read_text())["properties"])
LIVE_ACCOUNT, LIVE_REGION, LIVE_TEMPLATE = "452630323510", "ap-south-1", "lt-06f691fc1e4dfe3cc"
LIVE_REPOSITORY = f"{LIVE_ACCOUNT}.dkr.ecr.{LIVE_REGION}.amazonaws.com/ezil-mum-foundation-applicationimages439f25f1-milwdio3nbs6"
LIVE_RECORDS, LIVE_SECRET_BYTES, LIVE_RECORD_BYTES = 47, 64247, 1232
ARNS = ("stateMachineVersionArn", "preparationStateMachineVersionArn", "recoveryStateMachineVersionArn")


def compact(value):
    return json.dumps(value, separators=(",", ":"))


def live_record(n, previous_digest=None):
    """registry_fixture.record: the n-th synthetic release at live widths (n < 80 keeps versions two digits)."""
    lower = "sha256:" + format(n + 1, "064x")
    previous = previous_digest or "sha256:" + format(n + 4096, "064x")
    value = {"schemaVersion": 1, "accountId": LIVE_ACCOUNT, "region": LIVE_REGION, "namespace": "mum",
             "amiId": "ami-" + format(n + 1, "017x"), "recipeVersion": "1.0." + str(20 + n),
             "lowerImageDigest": lower, "lowerImageRef": LIVE_REPOSITORY + "@" + lower,
             "previousLowerImageDigest": previous, "previousLowerImageRef": LIVE_REPOSITORY + "@" + previous,
             "agentCommit": format(n + 1, "040x")}
    for key, machine in zip(ARNS, ("lifecycle", "rebase-preparation", "recovery")):
        value[key] = f"arn:aws:states:{LIVE_REGION}:{LIVE_ACCOUNT}:stateMachine:ezil-mum-{machine}:{10 + n}"
    value.update(launchTemplateId=LIVE_TEMPLATE, launchTemplateVersion=str(10 + n),
                 createdAt="2026-11-%02dT%02d:00:00.000Z" % (1 + n // 24, n % 24))
    return value


def live_history(count):
    records = []
    for n in range(count):
        records.append(live_record(n, records[-1]["lowerImageDigest"] if records else None))
    return records


def live_deployment(releases, newest):
    """registry_fixture.deployment: live-width network fields, the newest record's tuple, then the registry."""
    tuple_ = {k: newest[k] for k in ("amiId", "launchTemplateVersion", "stateMachineVersionArn", "lowerImageDigest",
                                     "previousLowerImageDigest", "preparationStateMachineVersionArn", "recoveryStateMachineVersionArn")}
    return {"accountId": LIVE_ACCOUNT, "region": LIVE_REGION, "namespace": "mum", "zoneId": "aps1-az1",
            "subnetId": "subnet-" + "1" * 17, "securityGroupId": "sg-" + "2" * 17,
            "instanceTypes": ["m6i.large", "m6i.xlarge", "m6i.2xlarge"],
            "storage": {"rootDeviceName": "/dev/sda1", "rootGiB": 30, "dataMinGiB": 20, "dataMaxGiB": 100},
            "dataKeyArn": f"arn:aws:kms:{LIVE_REGION}:{LIVE_ACCOUNT}:key/" + "3" * 8 + "-3333-3333-3333-" + "3" * 12,
            "launchTemplateId": LIVE_TEMPLATE, **tuple_, "releases": releases}


def live_secret(records, releases=None):
    """registry_fixture.secret: the pad holds the 47-record legacy secret at exactly the receipted live size."""
    key = renderer.LIFECYCLE_DEPLOYMENTS_KEY
    outer = {"EZIL_AWS_KILL_SWITCH": "1", "PAD": "", key: {LIVE_REGION: live_deployment(live_history(LIVE_RECORDS),
                                                                                       live_history(LIVE_RECORDS)[-1])}}
    outer["PAD"] = "x" * (LIVE_SECRET_BYTES - len(compact(outer).encode()))
    outer[key] = {LIVE_REGION: live_deployment(records if releases is None else releases, records[-1])}
    return outer


def encode(records):
    """A test-side compact-1 encoder written from the spec; lossless or refused (checked by the golden fixture)."""
    first = records[0]
    repository = first["lowerImageRef"].split("@", 1)[0]
    tuples = []
    for record in records:
        assert list(record) == list(SCHEMA_ORDER) and record["schemaVersion"] == 1
        assert all(record[key] == first[key] for key in ("accountId", "region", "namespace", "launchTemplateId"))
        previous = record["previousLowerImageDigest"]
        tuples.append([record["amiId"].removeprefix("ami-"), record["recipeVersion"],
                       record["lowerImageDigest"].removeprefix("sha256:"),
                       None if previous is None else previous.removeprefix("sha256:"), record["agentCommit"],
                       *(None if record[key] is None else record[key].split(":")[-1] for key in ARNS),
                       record["launchTemplateVersion"], record["createdAt"]])
    envelope = {"codec": "release-registry/compact-1", "accountId": first["accountId"], "region": first["region"],
                "namespace": first["namespace"], "launchTemplateId": first["launchTemplateId"],
                "repository": repository, "records": tuples}
    assert compact(renderer.expand_release_registry(envelope)) == compact(records), "encoding would lose information"
    return envelope


class ReleaseRegistryCodecTests(unittest.TestCase):
    """compact-1 at rest, legacy when rendered: app.env bytes are those of the equivalent legacy secret."""

    KEY = renderer.LIFECYCLE_DEPLOYMENTS_KEY

    def setUp(self):
        self.values = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}

    def rendered(self, values, environment="staging"):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, contextlib.ExitStack() as stack:
            if os.geteuid() != 0:
                stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                stack.enter_context(patch.object(renderer.os, "chown"))
                stack.enter_context(patch.object(renderer.os, "fchown"))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            renderer.render(values, Path(temporary), environment)
            return tuple((Path(temporary) / name).read_bytes() for name in ("app.env", "cron.env"))

    def assertRefusedWithoutOutput(self, values, message="Invalid release registry envelope", environment="staging"):
        with self.assertRaisesRegex(renderer.RenderError, message) as caught:
            renderer.validate(values, environment)
        self.assertNotIn("synthetic-value", str(caught.exception))
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, contextlib.ExitStack() as stack:
            if os.geteuid() != 0:
                stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                stack.enter_context(patch.object(renderer.os, "chown"))
                stack.enter_context(patch.object(renderer.os, "fchown"))
            printed = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            with self.assertRaises(renderer.RenderError):
                renderer.render(values, Path(temporary), environment)
            self.assertEqual(list(Path(temporary).iterdir()), [])  # no partial output: neither file is written
            self.assertEqual(printed.getvalue(), "")

    def rendered_registry(self, app):
        """The rendered map exactly as the app reads it, and the running-app releasesSha256 basis (rendered key order)."""
        lines = [line for line in app.decode().splitlines() if line.startswith(self.KEY + "=")]
        self.assertEqual(len(lines), 1)
        raw = lines[0][len(self.KEY) + 1:]
        return raw, json.loads(raw)

    def fixture_deployment(self, releases):
        # The registry sits mid-object, so an expansion that moved it would change the rendered bytes.
        return {LIVE_REGION: {"accountId": LIVE_ACCOUNT, "region": LIVE_REGION, "namespace": "mum",
                              "releases": releases, "launchTemplateId": LIVE_TEMPLATE, "launchTemplateVersion": "53"},
                "us-east-1": {"region": "us-east-1", "releases": [{"synthetic": "untouched-é"}]}}

    def test_declares_exactly_the_compact_codec_on_one_line(self):
        self.assertEqual(renderer.RELEASE_REGISTRY_CODECS, ("release-registry/compact-1",))
        source = Path(renderer.__file__).read_text().splitlines()
        self.assertEqual([line for line in source if line.startswith("RELEASE_REGISTRY_CODECS")],
                         ['RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)'])
        self.assertFalse(any(re.match(r"\s*(from|import)\s.*(rebase|json_tool|registry)", line) for line in source))

    def test_golden_fixture_expands_to_the_exact_legacy_list(self):
        legacy = renderer.expand_release_registry(CODEC_FIXTURE["compact"])
        self.assertEqual(compact(legacy), CODEC_FIXTURE["legacyCompactJson"])
        self.assertEqual(legacy, CODEC_FIXTURE["legacy"])
        self.assertTrue(all(list(record) == list(SCHEMA_ORDER) for record in legacy))
        self.assertEqual(SCHEMA_ORDER[-3:], ("launchTemplateId", "launchTemplateVersion", "createdAt"))
        # The test encoder matches the fixture both ways, so the synthetic registries below are canonical too.
        self.assertEqual(compact(encode(CODEC_FIXTURE["legacy"])), CODEC_FIXTURE["compactJson"])
        self.assertEqual(json.loads(CODEC_FIXTURE["compactJson"]), CODEC_FIXTURE["compact"])

    def test_every_invalid_fixture_envelope_is_refused_with_no_output(self):
        self.assertEqual(len(CODEC_FIXTURE["invalid"]), 12)
        for name, envelope in CODEC_FIXTURE["invalid"].items():
            with self.subTest(name=name):
                with self.assertRaisesRegex(renderer.RenderError, "Invalid release registry envelope"):
                    renderer.expand_release_registry(envelope)
                for form in (self.fixture_deployment(envelope), compact(self.fixture_deployment(envelope))):
                    self.assertRefusedWithoutOutput({**self.values, self.KEY: form})

    def test_further_noncanonical_envelopes_are_refused(self):
        good = CODEC_FIXTURE["compact"]

        def with_record(index, value, at=0):
            records = [list(record) for record in good["records"]]
            records[at][index] = value
            return {**good, "records": records}

        cases = {
            "missing key": {k: v for k, v in good.items() if k != "repository"},
            "codec type": {**good, "codec": ["release-registry/compact-1"]},
            "account width": {**good, "accountId": "45263032351"},
            "account digits only": {**good, "accountId": "45263032351a"},
            "region shape": {**good, "region": "ap-south-10"},
            "foreign region repository": {**good, "region": "us-east-1"},
            "namespace hyphen": {**good, "namespace": "mum-x"},
            "namespace length": {**good, "namespace": "m" * 22},
            "template uppercase": {**good, "launchTemplateId": "lt-06F691FC1E4DFE3CC"},
            "repository twice amazonaws": {**good, "repository": good["repository"] + "/x.amazonaws.com/y"},
            "repository uppercase": {**good, "repository": good["repository"].upper()},
            "repository empty path": {**good, "repository": f"{LIVE_ACCOUNT}.dkr.ecr.{LIVE_REGION}.amazonaws.com/"},
            "repository digest": {**good, "repository": good["repository"] + "@sha256:" + "0" * 64},
            "records object": {**good, "records": {"0": good["records"][0]}},
            "record object": {**good, "records": [dict(enumerate(good["records"][0]))]},
            "record string": {**good, "records": ["x" * 10]},
            "non-ascii": with_record(1, "1.0.６0"),
            "digest prefix kept": with_record(2, "sha256:" + good["records"][0][2]),
            "previous prefix kept": with_record(3, "sha256:" + "0" * 64, at=1),
            "digest short": with_record(2, "0" * 63),
            "commit long": with_record(4, "0" * 41),
            "zero version": with_record(5, "0"),
            "arn kept": with_record(6, "arn:aws:states:ap-south-1:452630323510:stateMachine:ezil-mum-rebase-preparation:30"),
            "template version too wide": with_record(8, "1" * 11),
            "created without millis": with_record(9, "2026-12-01T00:00:00Z"),
            "boolean element": with_record(7, True),
            "empty string": with_record(7, ""),
            "trailing newline": with_record(0, "0000000000000b000\n"),
        }
        for index in (0, 1, 2, 4, 8, 9):  # only previous digest and the two optional machine versions may be null
            cases[f"null element {index}"] = with_record(index, None)
        for name, envelope in cases.items():
            with self.subTest(name=name), self.assertRaisesRegex(renderer.RenderError, "Invalid release registry envelope"):
                renderer.expand_release_registry(envelope)
        for index, field in ((3, "previousLowerImageDigest"), (6, "preparationStateMachineVersionArn"),
                             (7, "recoveryStateMachineVersionArn")):
            with self.subTest(nullable=field):
                self.assertIsNone(renderer.expand_release_registry(with_record(index, None, at=2))[2][field])

    def test_legacy_lists_and_strings_pass_through_byte_for_byte(self):
        legacy = self.fixture_deployment(CODEC_FIXTURE["legacy"])
        rendered = renderer.validate({**self.values, self.KEY: legacy})[self.KEY]
        self.assertEqual(rendered, json.dumps(legacy, separators=(",", ":"), allow_nan=False))  # the pre-codec encoding
        for raw in (compact(legacy), json.dumps(legacy, indent=None), json.dumps(legacy, ensure_ascii=False),
                    '{"ap-south-1":{"releases":[]},"ap-south-1":{"releases":[1]}}', "{not json", '{"ap-south-1":{}}'):
            with self.subTest(raw=raw[:40]):
                self.assertIs(renderer.validate({**self.values, self.KEY: raw})[self.KEY], raw)
        self.assertEqual(self.rendered({**self.values, self.KEY: legacy}),
                         self.rendered({**self.values, self.KEY: compact(legacy)}))

    def test_compact_secret_renders_the_legacy_secret_bytes(self):
        legacy_secret = {**self.values, self.KEY: self.fixture_deployment(CODEC_FIXTURE["legacy"])}
        compact_secret = {**self.values, self.KEY: self.fixture_deployment(CODEC_FIXTURE["compact"])}
        frozen = json.loads(json.dumps(compact_secret))
        legacy_app = self.rendered(legacy_secret)
        for form in (compact_secret, {**self.values, self.KEY: compact(compact_secret[self.KEY])},
                     {**self.values, self.KEY: json.dumps(compact_secret[self.KEY])}):
            with self.subTest(form=type(form[self.KEY]).__name__):
                self.assertEqual(self.rendered(form), legacy_app)
        self.assertEqual(compact_secret, frozen)  # the secret value is never modified
        raw, rendered = self.rendered_registry(legacy_app[0])
        self.assertEqual(list(rendered), [LIVE_REGION, "us-east-1"])
        self.assertEqual(list(rendered[LIVE_REGION]), ["accountId", "region", "namespace", "releases",
                                                      "launchTemplateId", "launchTemplateVersion"])
        self.assertEqual(compact(rendered[LIVE_REGION]["releases"]), CODEC_FIXTURE["legacyCompactJson"])
        self.assertNotIn("release-registry/compact-1", legacy_app[0].decode())
        # The legacy JSON-string form of the same map renders the same bytes as well.
        self.assertEqual(self.rendered({**self.values, self.KEY: compact(legacy_secret[self.KEY])}), legacy_app)

    def test_production_refuses_the_compact_registry_in_either_form(self):
        production = {**self.values, "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work", "SUPABASE_DATABASE_URL": PRODUCTION_DB,
                      "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic", "STRIPE_SECRET": "sk_live_synthetic"}
        envelopes = (CODEC_FIXTURE["compact"], CODEC_FIXTURE["invalid"]["unknown-codec"], {})  # valid or not: never decoded
        for envelope in envelopes:
            deployment = self.fixture_deployment(envelope)
            for form in (deployment, compact(deployment), json.dumps(deployment)):
                with self.subTest(envelope=compact(envelope)[:40], form=type(form).__name__):
                    self.assertRefusedWithoutOutput({**production, self.KEY: form}, "^compact release registry is staging-only$",
                                                    "production")
        # Staging is unchanged: the same secret expands there.
        self.assertEqual(self.rendered({**self.values, self.KEY: self.fixture_deployment(CODEC_FIXTURE["compact"])}),
                         self.rendered({**self.values, self.KEY: self.fixture_deployment(CODEC_FIXTURE["legacy"])}))

    def test_production_legacy_output_is_byte_identical(self):
        production = {**self.values, "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work", "SUPABASE_DATABASE_URL": PRODUCTION_DB,
                      "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic", "STRIPE_SECRET": "sk_live_synthetic"}
        legacy = self.fixture_deployment(CODEC_FIXTURE["legacy"])

        def pre_codec(deployments, environment="staging"):  # the renderer's lifecycle encoding before the codec
            return json.dumps(deployments, separators=(",", ":"), allow_nan=False) if isinstance(deployments, dict) else deployments

        for form in (legacy, compact(legacy), json.dumps(legacy), "{not json", '{"ap-south-1":{"releases":[]}}'):
            with self.subTest(form=str(form)[:30]):
                values = {**production, self.KEY: form}
                self.assertEqual(renderer.validate(values, "production")[self.KEY], pre_codec(form))
                current = self.rendered(values, "production")
                with patch.object(renderer, "render_lifecycle_deployments", pre_codec):
                    self.assertEqual(current, self.rendered(values, "production"))
        # Live-width legacy registry in production: the same bytes the staging environment renders for the map.
        _, _, live = self.live_values(26, False)
        raw, _ = self.rendered_registry(self.rendered({**production, self.KEY: live[self.KEY]}, "production")[0])
        self.assertEqual(raw, compact(live[self.KEY]))

    def test_live_width_calibration_matches_the_receipted_secret(self):
        self.assertEqual(len(compact(live_secret(live_history(47))).encode()), LIVE_SECRET_BYTES)
        self.assertEqual(len(compact(live_secret(live_history(48))).encode()), 65480)
        self.assertEqual(len(compact(live_history(48)[-1]).encode()), LIVE_RECORD_BYTES)
        self.assertGreater(len(compact(live_secret(live_history(49))).encode()), 65536)  # why the codec exists

    def live_values(self, count, encoded):
        records = live_history(count)
        secret = live_secret(records, encode(records) if encoded else None)
        return records, secret, {**self.values, self.KEY: secret[self.KEY]}

    def test_live_width_48_record_registry_renders_identical_bytes(self):
        records, legacy_secret, legacy = self.live_values(48, False)
        _, compact_secret, compacted = self.live_values(48, True)
        self.assertLess(len(compact(compact_secret).encode()), len(compact(legacy_secret).encode()))
        legacy_app = self.rendered(legacy)
        for form in (compacted, {**self.values, self.KEY: compact(compacted[self.KEY])}):
            self.assertEqual(self.rendered(form), legacy_app)
        raw, rendered = self.rendered_registry(legacy_app[0])
        # The running-app probe hashes JSON.stringify(d.releases) in rendered key order: unchanged by the encoding.
        self.assertEqual(json.dumps(rendered[LIVE_REGION]["releases"], separators=(",", ":"), ensure_ascii=False),
                         compact(records))
        self.assertEqual(list(rendered[LIVE_REGION])[-1], "releases")

    def test_49_record_compact_secret_fits_and_renders_49_legacy_records(self):
        records, legacy_secret, _ = self.live_values(49, False)
        _, compact_secret, compacted = self.live_values(49, True)
        self.assertGreater(len(compact(legacy_secret).encode()), 65536)
        self.assertLessEqual(len(compact(compact_secret).encode()), 65536)
        raw, rendered = self.rendered_registry(self.rendered(compacted)[0])
        self.assertEqual(rendered[LIVE_REGION]["releases"], records)
        self.assertEqual(len(rendered[LIVE_REGION]["releases"]), 49)
        self.assertLessEqual(len(raw.encode()), 65536)  # the app's readLifecycleDeployments limit
        self.assertEqual(raw, compact({LIVE_REGION: live_deployment(records, records[-1])}))

    def test_expanded_map_past_the_app_byte_limit_is_refused(self):
        _, _, at_52 = self.live_values(52, True)
        raw, _ = self.rendered_registry(self.rendered(at_52)[0])
        self.assertLessEqual(len(raw.encode()), 65536)
        _, compact_secret, at_53 = self.live_values(53, True)
        self.assertLessEqual(len(compact(compact_secret).encode()), 65536)
        for form in (at_53, {**self.values, self.KEY: compact(at_53[self.KEY])}):
            self.assertRefusedWithoutOutput(form, "^Lifecycle deployments exceed")

    def test_json_string_map_with_an_envelope_is_strict(self):
        deployment = self.fixture_deployment(CODEC_FIXTURE["compact"])
        text = compact(deployment)
        self.assertEqual(renderer.validate({**self.values, self.KEY: text})[self.KEY],
                         compact(self.fixture_deployment(CODEC_FIXTURE["legacy"])))
        duplicate = text[:-1] + ',"us-east-1":{"region":"us-east-1"}}'
        constant = text[:-1] + ',"eu-west-1":{"x":NaN}}'
        for raw in (duplicate, constant):
            with self.subTest(raw=raw[-30:]):
                self.assertRefusedWithoutOutput({**self.values, self.KEY: raw}, "Invalid lifecycle deployments JSON")
        duplicate_envelope = text.replace('"codec":"release-registry/compact-1",',
                                          '"codec":"release-registry/compact-1","codec":"release-registry/compact-1",')
        self.assertNotEqual(duplicate_envelope, text)
        self.assertRefusedWithoutOutput({**self.values, self.KEY: duplicate_envelope}, "Invalid lifecycle deployments JSON")

    def test_errors_do_not_echo_values(self):
        secret_like = "synthetic-secret-never-log-" + "9" * 20
        envelope = {**CODEC_FIXTURE["compact"], "namespace": secret_like}
        with self.assertRaises(renderer.RenderError) as caught:
            renderer.validate({**self.values, self.KEY: self.fixture_deployment(envelope)})
        self.assertNotIn(secret_like, str(caught.exception))
        stderr = io.StringIO()
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, \
                patch.dict(renderer.ENVIRONMENTS, staging=(renderer.SECRET_ID, Path(temporary) / "env")), \
                patch.object(renderer, "fetch_secret", return_value={**self.values, self.KEY: self.fixture_deployment(envelope)}), \
                patch.object(renderer.os, "geteuid", return_value=0), contextlib.redirect_stderr(stderr):
            self.assertEqual(renderer.main(()), 1)
            self.assertFalse((Path(temporary) / "env").exists())
        self.assertNotIn(secret_like, stderr.getvalue())


class ComposeLineStrictSecretAndOutputDirTests(unittest.TestCase):
    """Docker Compose's raw env line bound, the strict SecretString parse, and the installer's --output-dir render."""

    KEY = renderer.LIFECYCLE_DEPLOYMENTS_KEY

    def setUp(self):
        self.values = {key: "synthetic-value-never-log-1234567890" for key in renderer.REQUIRED}

    @staticmethod
    def padded(size):
        """A legacy lifecycle map whose compact JSON is exactly `size` bytes."""
        base = {"ap-south-1": {"releases": [], "pad": ""}}
        base["ap-south-1"]["pad"] = "x" * (size - len(compact(base)))
        assert len(compact(base).encode()) == size
        return base

    @contextlib.contextmanager
    def as_root(self):
        with contextlib.ExitStack() as stack:
            if os.geteuid() != 0:
                stack.enter_context(patch.object(renderer.os, "geteuid", return_value=0))
                stack.enter_context(patch.object(renderer.os, "chown"))
                stack.enter_context(patch.object(renderer.os, "fchown"))
            yield

    def test_lifecycle_value_bound_is_65504_bytes_in_every_form(self):
        self.assertEqual((renderer.ENV_LINE_MAX_BYTES, renderer.LIFECYCLE_DEPLOYMENTS_MAX_BYTES), (65535, 65504))
        at, over = self.padded(65504), self.padded(65505)
        for form in (at, compact(at)):
            with self.subTest(form=type(form).__name__):
                value = renderer.validate({**self.values, self.KEY: form})[self.KEY]
                self.assertEqual(len(value.encode()), 65504)
                self.assertEqual(len(f"{self.KEY}={value}".encode()), 65535)
        for form in (over, compact(over), json.dumps(at)):  # a spaced legacy string over the bound is refused as is
            with self.subTest(form=str(form)[:20]), self.assertRaisesRegex(renderer.RenderError, "^Lifecycle deployments exceed"):
                renderer.validate({**self.values, self.KEY: form})
        # Expanded: 52 live-width records render 65,174 bytes; 53 render 66,407 and are refused.
        cases = ReleaseRegistryCodecTests("test_declares_exactly_the_compact_codec_on_one_line")
        cases.setUp()
        for count, ok in ((52, True), (53, False)):
            _, _, values = cases.live_values(count, True)
            with self.subTest(count=count):
                if ok:
                    self.assertLessEqual(len(renderer.validate(values)[self.KEY].encode()), 65504)
                else:
                    with self.assertRaisesRegex(renderer.RenderError, "^Lifecycle deployments exceed"):
                        renderer.validate(values)

    def test_every_app_env_line_is_below_65536_bytes(self):
        key = "STRIPE_WEBHOOK_SECRET"
        room = renderer.ENV_LINE_MAX_BYTES - len(key + "=")
        values = {**self.values, key: "w" * room}
        with self.as_root(), tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, \
                contextlib.redirect_stdout(io.StringIO()):
            renderer.render(values, Path(temporary))
            lines = (Path(temporary) / "app.env").read_bytes().split(b"\n")
        self.assertEqual(max(len(line) for line in lines), 65535)
        with self.assertRaisesRegex(renderer.RenderError, "^An app.env line exceeds"):
            renderer.validate({**self.values, key: "w" * (room + 1)})
        with self.assertRaisesRegex(renderer.RenderError, "^An app.env line exceeds"):
            renderer.validate({**self.values, key: "é" * ((room + 2) // 2)})  # bytes, not characters

    def fetch(self, secret_string):
        response = type("Response", (), {"returncode": 0, "stdout": json.dumps({"SecretString": secret_string})})()
        with patch.object(renderer.subprocess, "run", return_value=response):
            return renderer.fetch_secret()

    def test_fetch_secret_refuses_duplicate_keys_and_non_finite_numbers(self):
        envelope = self.fixture_secret()
        self.assertEqual(self.fetch(envelope), json.loads(envelope))
        cases = {
            "top level": envelope.replace("{", '{"CRON_SECRET": "synthetic-duplicate-1234567890", ', 1),
            "records in the envelope": envelope.replace('"records": [', '"records": [], "records": [', 1),
            "NaN": envelope.replace("{", '{"N": NaN, ', 1),
            "Infinity": envelope.replace("{", '{"N": Infinity, ', 1),
            "overflowing float": envelope.replace("{", '{"N": 1e400, ', 1),
        }
        for name, secret in cases.items():
            with self.subTest(case=name):
                self.assertNotEqual(secret, envelope)
                with self.assertRaisesRegex(renderer.RenderError, "Duplicate JSON key|Non-finite JSON number") as caught:
                    self.fetch(secret)
                self.assertNotIn("synthetic", str(caught.exception))
        self.assertEqual(self.fetch('{"N": 1.5}'), {"N": 1.5})

    def fixture_secret(self):
        deployment = {"ap-south-1": {"region": "ap-south-1", "releases": CODEC_FIXTURE["compact"]}}
        return json.dumps({**self.values, self.KEY: deployment})

    def test_duplicate_secret_keys_fail_main_before_anything_is_written(self):
        secret = self.fixture_secret().replace('"records": [', '"records": [], "records": [', 1)
        response = type("Response", (), {"returncode": 0, "stdout": json.dumps({"SecretString": secret})})()
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, self.as_root(), \
                patch.object(renderer.subprocess, "run", return_value=response), \
                contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()) as printed:
            self.assertEqual(renderer.main(["staging", "--output-dir", temporary]), 1)
            self.assertEqual(list(Path(temporary).iterdir()), [])
        self.assertEqual(printed.getvalue(), "")

    def test_output_dir_renders_the_same_files_into_an_existing_absolute_directory(self):
        values = {**self.values, self.KEY: {"ap-south-1": {"region": "ap-south-1", "releases": CODEC_FIXTURE["compact"]}}}
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary, self.as_root():
            target, reference = Path(temporary) / "out", Path(temporary) / "reference"
            target.mkdir()
            with patch.object(renderer, "fetch_secret", return_value=values) as fetch, \
                    contextlib.redirect_stdout(io.StringIO()) as printed:
                self.assertEqual(renderer.main(["staging", "--output-dir", str(target)]), 0)
            fetch.assert_called_once_with("ezil-os/billing-staging/app")
            with contextlib.redirect_stdout(io.StringIO()) as expected:
                renderer.render(values, reference)
            self.assertEqual(printed.getvalue(), expected.getvalue())
            for name in ("app.env", "cron.env"):
                self.assertEqual((target / name).read_bytes(), (reference / name).read_bytes())
                self.assertEqual(stat.S_IMODE((target / name).stat().st_mode), 0o600)
            self.assertEqual(sorted(p.name for p in target.iterdir()), ["app.env", "cron.env"])
            # Production selects its own secret with the same option.
            production = {**values, "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work", "SUPABASE_DATABASE_URL": PRODUCTION_DB,
                          "STRIPE_PUBLISHABLE_KEY": "pk_live_synthetic", "STRIPE_SECRET": "sk_live_synthetic",
                          self.KEY: {"ap-south-1": {"releases": []}}}
            with patch.object(renderer, "fetch_secret", return_value=production) as fetch, \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(renderer.main(["production", "--output-dir", str(target)]), 0)
            fetch.assert_called_once_with("ezil-os/production/app")

    def test_output_dir_option_is_strict(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            directory, file, link = Path(temporary) / "dir", Path(temporary) / "file", Path(temporary) / "link"
            directory.mkdir()
            file.write_text("x")
            link.symlink_to(directory)
            for argv in (["staging", "--output-dir", "relative/dir"], ["staging", "--output-dir", str(directory / "missing")],
                         ["staging", "--output-dir", str(file)], ["staging", "--output-dir", str(link)],
                         ["staging", "--output-dir", str(link) + "/"], ["staging", "--output-dir", ""],
                         ["staging", "--output-dir"], ["staging", "--out", str(directory)], ["--output-dir", str(directory)],
                         ["staging", "--output-dir", str(directory), "extra"], ["prod", "--output-dir", str(directory)],
                         ["staging", str(directory)]):
                with self.subTest(argv=argv), self.as_root(), patch.object(renderer, "fetch_secret") as fetch, \
                        contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(renderer.main(argv), 1)
                    fetch.assert_not_called()
            self.assertEqual(list(directory.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
