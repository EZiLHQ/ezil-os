"""Mock-only proof of the provider-side conditional commit (secret_cas.py). No AWS, no network, synthetic values.

FakeSecret follows the Secrets Manager API reference for the four calls used: PutSecretValue (implicit AWSCURRENT
move without VersionStages, label moves, ClientRequestToken idempotency), GetSecretValue (VersionId/VersionStage),
and UpdateSecretVersionStage (fails when the label is attached to a version other than RemoveFromVersionId;
moving AWSCURRENT moves AWSPREVIOUS). Errors surface as ValueError, as json-tool's secret_aws raises them.
"""
import json
from pathlib import Path
import sys
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import secret_cas as cas  # noqa: E402

SECRET = "ezil-os/billing-staging/app"


class FakeSecret:
    def __init__(self, initial):
        self.versions = {}
        self.denied, self.lose_response, self.before, self.after = set(), set(), {}, None
        self.calls = []
        self._create(str(uuid.UUID(int=1)), initial, None)

    def holder(self, label):
        return next((v for v, data in self.versions.items() if label in data["stages"]), None)

    def _move(self, label, target):
        old = self.holder(label)
        if old is not None:
            self.versions[old]["stages"].discard(label)
        self.versions[target]["stages"].add(label)
        if label == cas.CURRENT and old is not None and old != target:
            self._move(cas.PREVIOUS, old)

    def _create(self, token, value, stages):
        self.versions[token] = {"SecretString": value, "stages": set()}
        for label in stages or [cas.CURRENT]:
            self._move(label, token)

    def outside_put(self, value):
        """A writer outside the protocol: plain PutSecretValue, implicit AWSCURRENT move."""
        token = str(uuid.uuid4())
        self._create(token, value, None)
        return token

    def __call__(self, args, payload=None):
        op = args[0]
        self.calls.append(op)
        if op in self.before:
            self.before.pop(op)(self)
        if op in self.denied:
            raise ValueError("Secrets Manager command failed (details suppressed)")
        flag = lambda name: args[args.index(name) + 1] if name in args else None
        assert flag("--secret-id") in (SECRET, None)
        if op == "get-secret-value":
            version, stage = flag("--version-id"), flag("--version-stage")
            if version is None:
                version = self.holder(stage or cas.CURRENT)
            if version not in self.versions or (stage and stage not in self.versions[version]["stages"]):
                raise ValueError("Secrets Manager command failed (details suppressed)")
            data = self.versions[version]
            result = {"VersionId": version, "SecretString": data["SecretString"], "VersionStages": sorted(data["stages"])}
        elif op == "describe-secret":
            result = {"Name": SECRET, "VersionIdsToStages": {v: sorted(d["stages"]) for v, d in self.versions.items() if d["stages"]}}
        elif op == "put-secret-value":
            request = json.loads(payload)
            token = request["ClientRequestToken"]
            if token in self.versions:
                if self.versions[token]["SecretString"] != request["SecretString"]:
                    raise ValueError("Secrets Manager command failed (details suppressed)")  # ResourceExistsException
            else:
                self._create(token, request["SecretString"], request.get("VersionStages"))
            result = {"VersionId": token, "VersionStages": sorted(self.versions[token]["stages"])}
        elif op == "update-secret-version-stage":
            label, move_to, remove_from = flag("--version-stage"), flag("--move-to-version-id"), flag("--remove-from-version-id")
            attached = self.holder(label)
            if (attached is not None and attached != move_to and remove_from != attached) or \
                    (move_to is not None and move_to not in self.versions):
                raise ValueError("Secrets Manager command failed (details suppressed)")  # InvalidParameterException
            if move_to is None:
                self.versions[attached]["stages"].discard(label)
            else:
                self._move(label, move_to)
            result = {"VersionId": move_to or remove_from}
        else:
            raise AssertionError("unexpected call " + op)
        if op in self.lose_response:
            self.lose_response.discard(op)
            raise ValueError("Secrets Manager command failed (details suppressed)")  # applied, response lost
        if self.after is not None and self.after(args):
            self.after = None
        return result

    def current(self):
        return self.holder(cas.CURRENT)


def secret(registry):
    return json.dumps({"EZIL_AWS_KILL_SWITCH": "1", "SYNTHETIC": registry}, separators=(",", ":"))


class ConditionalCommitTests(unittest.TestCase):
    def setUp(self):
        self.store = FakeSecret(secret("legacy-48"))
        self.prior = self.store(["get-secret-value", "--secret-id", SECRET])
        self.candidate = secret("compact-48")

    def assertUntouched(self):
        self.assertEqual(self.store.current(), self.prior["VersionId"])
        self.assertEqual(self.store.versions[self.prior["VersionId"]]["SecretString"], self.prior["SecretString"])

    def test_token_is_deterministic_bounded_and_bound_to_prior_and_bytes(self):
        token = cas.candidate_token(self.prior["VersionId"], self.candidate)
        self.assertEqual(token, cas.candidate_token(self.prior["VersionId"], self.candidate))
        self.assertEqual(str(uuid.UUID(token)), token)
        self.assertTrue(32 <= len(token) <= 64)
        self.assertNotEqual(token, cas.candidate_token(str(uuid.UUID(int=2)), self.candidate))
        self.assertNotEqual(token, cas.candidate_token(self.prior["VersionId"], self.candidate + " "))

    def test_commit_moves_current_only_from_the_exact_prior_and_cleans_the_label(self):
        result = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertEqual(result["outcome"], "committed")
        self.assertEqual(result["label"], "released")
        token = result["versionId"]
        self.assertEqual(self.store.current(), token)
        self.assertEqual(self.store.holder(cas.PREVIOUS), self.prior["VersionId"])
        self.assertIsNone(self.store.holder(cas.LABEL))
        self.assertEqual(len(self.store.versions), 2)
        current = self.store(["get-secret-value", "--secret-id", SECRET])
        self.assertTrue(cas.committed_by_protocol(current, self.prior["VersionId"]))
        # The candidate was never current before the conditional move.
        self.assertLess(self.store.calls.index("put-secret-value"), self.store.calls.index("update-secret-version-stage"))

    def test_stale_writer_between_read_and_commit_is_preserved_and_candidate_never_current(self):
        outside = {}
        token = cas.candidate_token(self.prior["VersionId"], self.candidate)

        def race(args):  # the outside writer lands right after the candidate readback, before any commit step
            if args[0] == "get-secret-value" and token in args:
                outside["id"] = self.store.outside_put(secret("gate-flip"))
                return True
            return False
        self.store.after = race
        with self.assertRaisesRegex(ValueError, "secret changed before conditional commit; outside write preserved"):
            cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertEqual(self.store.current(), outside["id"])
        self.assertEqual(self.store.versions[outside["id"]]["SecretString"], secret("gate-flip"))
        self.assertNotIn(cas.CURRENT, self.store.versions[token]["stages"])
        self.assertIsNone(self.store.holder(cas.LABEL))
        # Recovery: recompute the candidate from the new AWSCURRENT after review; both changes survive.
        prior = self.store(["get-secret-value", "--secret-id", SECRET])
        merged = secret("compact-48+gate-flip")
        self.assertEqual(cas.conditional_put(self.store, SECRET, prior, merged)["outcome"], "committed")
        self.assertEqual(self.store.holder(cas.PREVIOUS), outside["id"])

    def test_stale_prior_refuses_before_any_write(self):
        self.store.outside_put(secret("gate-flip"))
        with self.assertRaisesRegex(ValueError, "outside write preserved"):
            cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertNotIn("put-secret-value", self.store.calls)

    def test_retry_after_candidate_put_response_lost_is_idempotent(self):
        self.store.lose_response.add("put-secret-value")
        with self.assertRaises(ValueError):
            cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertUntouched()
        token = cas.candidate_token(self.prior["VersionId"], self.candidate)
        self.assertEqual(self.store.versions[token]["stages"], {cas.LABEL})
        result = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertEqual((result["outcome"], result["versionId"]), ("committed", token))
        self.assertEqual(len(self.store.versions), 2)  # no duplicate version from the retry

    def test_commit_response_lost_is_proven_from_provider_state_and_rerun_is_a_noop(self):
        self.store.lose_response.add("update-secret-version-stage")
        result = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertEqual(result["outcome"], "committed")
        puts = self.store.calls.count("put-secret-value")
        again = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertEqual(again["outcome"], "already-committed")
        self.assertEqual(self.store.calls.count("put-secret-value"), puts)
        self.assertEqual(len(self.store.versions), 2)

    def test_missing_stage_permission_refuses_with_current_unchanged_and_inert_label(self):
        self.store.denied.add("update-secret-version-stage")
        with self.assertRaisesRegex(ValueError, "conditional commit refused; AWSCURRENT unchanged"):
            cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertUntouched()
        token = cas.candidate_token(self.prior["VersionId"], self.candidate)
        self.assertEqual(self.store.versions[token]["stages"], {cas.LABEL})  # inert: not current, never read
        reader = self.store(["get-secret-value", "--secret-id", SECRET])  # every app/host reader uses AWSCURRENT
        self.assertEqual(reader["SecretString"], self.prior["SecretString"])
        self.store.denied.clear()
        self.assertEqual(cas.conditional_put(self.store, SECRET, self.prior, self.candidate)["outcome"], "committed")
        self.assertEqual(len(self.store.versions), 2)

    def test_conflicting_bytes_under_the_same_token_are_refused_by_the_provider(self):
        token = cas.candidate_token(self.prior["VersionId"], self.candidate)
        self.store._create(token, secret("different"), [cas.LABEL])
        with self.assertRaises(ValueError):
            cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertUntouched()

    def test_off_protocol_writer_after_commit_is_detected_and_ours_kept_as_previous(self):
        result = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        outside = self.store.outside_put(secret("legacy-48"))  # stale plain put from the old read
        current = self.store(["get-secret-value", "--secret-id", SECRET])
        previous = self.store(["get-secret-value", "--secret-id", SECRET, "--version-stage", cas.PREVIOUS])
        self.assertEqual((current["VersionId"], previous["VersionId"]), (outside, result["versionId"]))
        self.assertFalse(cas.committed_by_protocol(current, previous["VersionId"]))
        self.assertTrue(cas.committed_by_protocol(previous, self.prior["VersionId"]))
        with self.assertRaisesRegex(ValueError, "outside write preserved"):
            cas.conditional_put(self.store, SECRET, self.prior, self.candidate)

    def test_third_party_labels_are_never_altered(self):
        # Our private label already on someone else's version: refuse before any write, nothing moves.
        other = self.store.outside_put(secret("x"))
        self.store._move("OPS-PIN", self.prior["VersionId"])
        self.store._move(cas.LABEL, self.prior["VersionId"])
        before = {v: set(d["stages"]) for v, d in self.store.versions.items()}
        prior = self.store(["get-secret-value", "--secret-id", SECRET])
        with self.assertRaisesRegex(ValueError, "private staging label is attached to another secret version"):
            cas.conditional_put(self.store, SECRET, prior, self.candidate)
        self.assertNotIn("put-secret-value", self.store.calls)
        self.assertEqual({v: set(d["stages"]) for v, d in self.store.versions.items()}, before)
        self.assertEqual(prior["VersionId"], other)

    def test_unrelated_custom_labels_survive_the_commit(self):
        self.store._move("OPS-PIN", self.prior["VersionId"])
        result = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        self.assertEqual(self.store.versions[self.prior["VersionId"]]["stages"], {"OPS-PIN", cas.PREVIOUS})
        self.assertEqual(self.store.versions[result["versionId"]]["stages"], {cas.CURRENT})

    def test_restore_returns_the_exact_original_version_conditionally(self):
        committed = cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        current = self.store(["get-secret-value", "--secret-id", SECRET])
        result = cas.conditional_restore(self.store, SECRET, current, self.prior["VersionId"])
        self.assertEqual(result["outcome"], "restored")
        self.assertEqual(self.store.current(), self.prior["VersionId"])  # same VersionId, same bytes
        self.assertEqual(self.store.versions[self.prior["VersionId"]]["SecretString"], self.prior["SecretString"])
        self.assertEqual(self.store.holder(cas.PREVIOUS), committed["versionId"])

    def test_restore_refuses_a_stale_or_unpermitted_move(self):
        cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        current = self.store(["get-secret-value", "--secret-id", SECRET])
        self.store.denied.add("update-secret-version-stage")
        with self.assertRaisesRegex(ValueError, "conditional restore refused; AWSCURRENT unchanged"):
            cas.conditional_restore(self.store, SECRET, current, self.prior["VersionId"])
        self.assertEqual(self.store.current(), current["VersionId"])
        self.store.denied.clear()
        outside = self.store.outside_put(secret("gate-flip"))
        with self.assertRaisesRegex(ValueError, "conditional restore refused; AWSCURRENT unchanged|outside write preserved"):
            cas.conditional_restore(self.store, SECRET, current, self.prior["VersionId"])
        self.assertEqual(self.store.current(), outside)

    def test_restore_with_a_lost_failure_and_stale_reads_never_reports_success(self):
        # The pre-compaction snapshot (original AWSCURRENT, an older AWSPREVIOUS) is what a stale read may return.
        older = self.store.outside_put(secret("older"))
        self.store._move(cas.CURRENT, self.prior["VersionId"])  # original current again; AWSPREVIOUS = older
        before_compaction = {v: set(d["stages"]) for v, d in self.store.versions.items()}
        cas.conditional_put(self.store, SECRET, self.prior, self.candidate)
        current = self.store(["get-secret-value", "--secret-id", SECRET])
        live = self.store.versions
        stale = {v: dict(d, stages=set(before_compaction.get(v, set()))) for v, d in live.items()}

        def stale_reads(args):
            # The stage move failed; every later read answers from the stale pre-compaction snapshot.
            if args[0] == "update-secret-version-stage":
                self.store.versions = stale
            return False
        self.store.denied.add("update-secret-version-stage")
        self.store.after = stale_reads
        self.store.before["update-secret-version-stage"] = lambda s: setattr(s, "versions", stale)
        with self.assertRaisesRegex(ValueError, "conditional restore not proven; AWSPREVIOUS is not the compact version"):
            cas.conditional_restore(self.store, SECRET, current, self.prior["VersionId"])
        self.store.versions = live
        self.assertEqual((self.store.current(), self.store.holder(cas.PREVIOUS)), (current["VersionId"], self.prior["VersionId"]))
        self.assertNotEqual(older, current["VersionId"])

    def test_label_cleanup_never_touches_another_version(self):
        token = cas.candidate_token(self.prior["VersionId"], self.candidate)
        self.assertEqual(cas.release_label(self.store, SECRET, token), "absent")
        other = self.store.outside_put(secret("x"))
        self.store._move(cas.LABEL, other)
        self.assertEqual(cas.release_label(self.store, SECRET, self.prior["VersionId"]), "absent")
        self.assertEqual(self.store.holder(cas.LABEL), other)
        self.assertEqual(cas.release_label(self.store, SECRET, other), "released")
        self.assertEqual(self.store.holder(cas.CURRENT), other)


if __name__ == "__main__":
    unittest.main()
