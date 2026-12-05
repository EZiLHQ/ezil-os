#!/usr/bin/env python3
"""Unprivileged unit tests for the managed panel's owner intent (panel_intent.py):
  * a container-local caller without a valid control-plane intent is refused;
  * a forged, widened (any field changed), other-computer, other-generation, other-epoch,
    other-boot, expired, not-yet-valid or over-long intent is refused;
  * the MAC key is this epoch's control key, domain-separated from gw1 edge MACs;
  * launches are counted per operation and a redelivered intent gets no more;
  * a model outside the intent is refused; the forwarder's view consumes nothing.
Run: python3 -m unittest -v test_panel_intent   (from infra/host-agent/test)."""
import copy
import hashlib
import hmac
import os
import shutil
import sys
import tempfile
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import panel_forwarder, panel_intent  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

FG, SMALL = "claude-opus-5-5", "claude-haiku-5-5"
STATE = []


def setUpModule():
    STATE.append(tempfile.mkdtemp(prefix="ezil-panel-intent-"))


def tearDownModule():
    shutil.rmtree(STATE[0], True)


def fresh_state():
    return tempfile.mkdtemp(dir=STATE[0])


def counters(state):
    with open(os.path.join(state, panel_intent.COUNTER_FILE)) as f:
        return f.read()

KEY = b"k" * 32
OTHER_KEY = b"x" * 32
NOW = 1_800_000_000_000
BINDING = {"computerId": "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d", "generation": 3, "leaseEpoch": 7,
           "bootId": "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f"}


def intent(**over):
    i = {"v": 1, "operationId": "11111111-2222-4333-8444-555555555555", "ownerUserId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
         **BINDING, "models": {"foreground": "claude-opus-5-5", "small": "claude-haiku-5-5"},
         "maxLaunches": 3, "notBefore": NOW - 1000, "notAfter": NOW + 600_000}
    i.update(over)
    return i


def gate(delivered, key=KEY, clock=lambda: NOW, state=None):
    return panel_intent.IntentGate(lambda: delivered, lambda: key, dict(BINDING), clock, state or fresh_state())


def code(fn):
    try:
        fn()
    except Refused as e:
        return e.code
    return None


class Verify(unittest.TestCase):
    def test_valid_intent_is_accepted(self):
        i = intent()
        self.assertEqual(panel_intent.verify(i, panel_intent.sign(KEY, i), KEY, BINDING, NOW), i)

    def test_container_peer_without_any_intent_is_refused(self):
        self.assertEqual(code(lambda: gate(None).authorize("claude-opus-5-5")), "panel_not_authorized")

    def test_forged_or_unsigned_intent_is_refused(self):
        i = intent()
        for mac in (panel_intent.sign(OTHER_KEY, i), "0" * 64, "", None, panel_intent.sign(KEY, i).upper()):
            self.assertIn(code(lambda: panel_intent.verify(i, mac, KEY, BINDING, NOW)),
                          ("panel_intent_bad_mac", "panel_intent_malformed"))

    def test_gw1_edge_mac_never_doubles_as_an_intent_mac(self):
        i = intent()
        plain = hmac.new(KEY, panel_intent.canonical(i), hashlib.sha256).hexdigest()
        gw1 = hmac.new(KEY, b"gw1|" + panel_intent.canonical(i), hashlib.sha256).hexdigest()
        for mac in (plain, gw1):
            self.assertEqual(code(lambda: panel_intent.verify(i, mac, KEY, BINDING, NOW)), "panel_intent_bad_mac")

    def test_any_widened_field_breaks_the_mac(self):
        signed = intent()
        mac = panel_intent.sign(KEY, signed)
        for k, v in (("maxLaunches", 64), ("notAfter", NOW + 3_000_000), ("models", {"foreground": "claude-opus-5-5", "small": "claude-opus-5-5"}),
                     ("operationId", "99999999-2222-4333-8444-555555555555"), ("ownerUserId", "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee")):
            widened = copy.deepcopy(signed)
            widened[k] = v
            self.assertEqual(code(lambda: panel_intent.verify(widened, mac, KEY, BINDING, NOW)), "panel_intent_bad_mac", k)

    def test_other_computer_generation_epoch_or_boot_is_refused(self):
        for k, v in (("computerId", "9f8e7d6c-5b4a-4321-9876-543210fedcba"), ("generation", 4), ("leaseEpoch", 8),
                     ("bootId", "00000000-0000-4000-8000-000000000000")):
            i = intent(**{k: v})
            self.assertEqual(code(lambda: panel_intent.verify(i, panel_intent.sign(KEY, i), KEY, BINDING, NOW)),
                             "panel_intent_other_computer", k)

    def test_time_window(self):
        expired = intent(notAfter=NOW)
        early = intent(notBefore=NOW + 60_000, notAfter=NOW + 120_000)
        too_long = intent(notAfter=NOW - 1000 + panel_intent.MAX_WINDOW_MS + 1)
        self.assertEqual(code(lambda: panel_intent.verify(expired, panel_intent.sign(KEY, expired), KEY, BINDING, NOW)), "panel_intent_expired")
        self.assertEqual(code(lambda: panel_intent.verify(early, panel_intent.sign(KEY, early), KEY, BINDING, NOW)), "panel_intent_not_yet_valid")
        self.assertEqual(code(lambda: panel_intent.verify(too_long, panel_intent.sign(KEY, too_long), KEY, BINDING, NOW)), "panel_intent_malformed")

    def test_malformed_shapes_are_refused(self):
        bad = [intent(v=2), {**intent(), "extra": 1}, intent(generation="3"), intent(maxLaunches=0),
               intent(maxLaunches=panel_intent.MAX_LAUNCHES + 1), intent(models={"foreground": "gpt-5"}),
               intent(models={"foreground": "claude-opus-5-5", "small": "claude opus"}), intent(operationId="op-1"),
               intent(generation=True)]
        missing = intent()
        del missing["bootId"]
        bad.append(missing)
        for i in bad:
            self.assertEqual(code(lambda: panel_intent.verify(i, panel_intent.sign(KEY, i), KEY, BINDING, NOW)), "panel_intent_malformed", i)

    def test_short_or_missing_key_fails_closed(self):
        i = intent()
        for key in (b"", b"k" * 31, None):
            self.assertEqual(code(lambda: panel_intent.verify(i, panel_intent.sign(KEY, i), key, BINDING, NOW)), "panel_intent_no_key")


class Gate(unittest.TestCase):
    def test_launches_are_counted_per_operation_and_redelivery_gets_no_more(self):
        i = intent(maxLaunches=2)
        g = gate((i, panel_intent.sign(KEY, i)))
        self.assertEqual(g.authorize(FG)["operationId"], i["operationId"])
        g.authorize(SMALL)
        self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_exhausted")
        self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_exhausted")

    def test_a_new_operation_starts_its_own_count(self):
        delivered = []
        g = panel_intent.IntentGate(lambda: delivered[-1], lambda: KEY, dict(BINDING), lambda: NOW, fresh_state())
        first = intent(maxLaunches=1)
        delivered.append((first, panel_intent.sign(KEY, first)))
        g.authorize(FG)
        self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_exhausted")
        second = intent(maxLaunches=1, operationId="22222222-2222-4333-8444-555555555555")
        delivered.append((second, panel_intent.sign(KEY, second)))
        self.assertEqual(g.authorize(FG)["operationId"], second["operationId"])

    def test_model_is_required_and_must_be_in_the_intent_without_consuming(self):
        i = intent(maxLaunches=1)
        g = gate((i, panel_intent.sign(KEY, i)))
        for model in ("claude-fable-5-1", None, "", 5):
            self.assertEqual(code(lambda: g.authorize(model)), "panel_intent_model")
        with self.assertRaises(TypeError):
            g.authorize()
        self.assertEqual(g.authorize(FG)["operationId"], i["operationId"])

    def test_expiry_during_a_session_refuses_new_launches(self):
        now = [NOW]
        i = intent(notAfter=NOW + 10_000)
        g = gate((i, panel_intent.sign(KEY, i)), clock=lambda: now[0])
        g.authorize(FG)
        now[0] = NOW + 10_000
        self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_expired")
        self.assertIsNone(g.current())

    def test_probes_have_their_own_budget_and_sessions_keep_max_launches(self):
        i = intent(maxLaunches=1)
        g = gate((i, panel_intent.sign(KEY, i)))
        self.assertEqual(g.remaining(i), (1, panel_intent.PROBE_LAUNCHES))
        for _ in range(panel_intent.PROBE_LAUNCHES):
            g.authorize(FG, probe=True)
        self.assertEqual(code(lambda: g.authorize(FG, probe=True)), "panel_intent_probes_exhausted")
        self.assertEqual(g.remaining(i), (1, 0))
        g.authorize(FG)
        self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_exhausted")
        self.assertEqual(g.remaining(i), (0, 0))
        self.assertLessEqual(panel_intent.PROBE_LAUNCHES, 32)      # bounded; never the session budget

    def test_another_operation_is_refused_before_anything_is_consumed(self):
        i = intent(maxLaunches=1)
        g = gate((i, panel_intent.sign(KEY, i)))
        for probe in (False, True):
            self.assertEqual(code(lambda: g.authorize(FG, operation_id="44444444-2222-4333-8444-555555555555", probe=probe)),
                             "panel_intent_other_operation")
        self.assertEqual(g.remaining(i), (1, panel_intent.PROBE_LAUNCHES))
        self.assertEqual(g.authorize(FG, operation_id=i["operationId"])["operationId"], i["operationId"])

    def test_remaining_is_zero_when_the_count_cannot_be_read(self):
        state = fresh_state()
        with open(os.path.join(state, panel_intent.COUNTER_FILE), "wb") as f:
            f.write(b"not json")
        i = intent()
        self.assertEqual(gate((i, panel_intent.sign(KEY, i)), state=state).remaining(i), (0, 0))

    def test_current_view_consumes_nothing_and_hides_invalid_intents(self):
        i = intent(maxLaunches=1)
        g = gate((i, panel_intent.sign(KEY, i)))
        for _ in range(3):
            self.assertEqual(g.current()["operationId"], i["operationId"])
        g.authorize(FG)
        self.assertIsNone(gate((i, panel_intent.sign(OTHER_KEY, i))).current())
        self.assertIsNone(gate(None).current())


class CounterPersistence(unittest.TestCase):
    """Lane 3 review #2: an agent restart on the same boot must not reset the launch cap."""

    def test_a_restarted_agent_on_the_same_boot_keeps_the_count(self):
        state = fresh_state()
        i = intent(maxLaunches=2)
        delivered = (i, panel_intent.sign(KEY, i))
        gate(delivered, state=state).authorize(FG)
        gate(delivered, state=state).authorize(FG)          # a restarted agent: new gate, same state
        self.assertEqual(code(lambda: gate(delivered, state=state).authorize(FG)), "panel_intent_exhausted")
        self.assertEqual(os.stat(os.path.join(state, panel_intent.COUNTER_FILE)).st_mode & 0o777, 0o600)

    def test_count_is_written_before_the_launch_is_allowed(self):
        state = fresh_state()
        i = intent(maxLaunches=5)
        g = gate((i, panel_intent.sign(KEY, i)), state=state)
        with unittest.mock.patch.object(panel_intent, "write_file_durable_at", side_effect=OSError(28, "no space")):
            self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_counter_unwritable")
        g.authorize(FG)
        self.assertIn(i["operationId"], counters(state))

    def test_unreadable_or_forged_counter_refuses(self):
        i = intent()
        for content in (b"not json", b"[]", b'{"op": {"used": -1, "notAfter": 1}}', b'{"op": {"used": "0", "notAfter": 1}}',
                        b'{"op": {"used": 0, "probes": -1, "notAfter": 1}}', b'{"op": {"used": 0, "probes": "1", "notAfter": 1}}'):
            state = fresh_state()
            with open(os.path.join(state, panel_intent.COUNTER_FILE), "wb") as f:
                f.write(content)
            self.assertEqual(code(lambda: gate((i, panel_intent.sign(KEY, i)), state=state).authorize(FG)),
                             "panel_intent_counter_unreadable", content)
        state = fresh_state()
        os.symlink("/etc/passwd", os.path.join(state, panel_intent.COUNTER_FILE))
        self.assertEqual(code(lambda: gate((i, panel_intent.sign(KEY, i)), state=state).authorize(FG)),
                         "panel_intent_counter_unreadable")

    def test_a_count_written_before_probe_budgets_still_counts(self):
        state = fresh_state()
        i = intent(maxLaunches=2)
        with open(os.path.join(state, panel_intent.COUNTER_FILE), "w") as f:
            f.write('{"%s": {"used": 1, "notAfter": %d}}' % (i["operationId"], i["notAfter"]))
        g = gate((i, panel_intent.sign(KEY, i)), state=state)
        self.assertEqual(g.remaining(i), (1, panel_intent.PROBE_LAUNCHES))
        g.authorize(FG, probe=True)
        g.authorize(FG)
        self.assertEqual(code(lambda: g.authorize(FG)), "panel_intent_exhausted")
        self.assertIn('"probes": 1', counters(state))

    def test_expired_operations_are_pruned_and_the_count_is_bounded(self):
        state = fresh_state()
        now = [NOW]
        old = intent(operationId="33333333-2222-4333-8444-555555555555", notAfter=NOW + 10_000)
        gate((old, panel_intent.sign(KEY, old)), state=state, clock=lambda: now[0]).authorize(FG)
        now[0] = NOW + 20_000
        cur = intent(notBefore=NOW + 15_000, notAfter=NOW + 600_000)
        gate((cur, panel_intent.sign(KEY, cur)), state=state, clock=lambda: now[0]).authorize(FG)
        stored = counters(state)
        self.assertNotIn(old["operationId"], stored)
        self.assertIn(cur["operationId"], stored)


class Composition(unittest.TestCase):
    """Lane 3 review #1: the forwarder is authorized only by the SAME operation and both models."""

    def setUp(self):
        self.delivered = []
        self.g = panel_intent.IntentGate(lambda: self.delivered[-1] if self.delivered else None, lambda: KEY,
                                         dict(BINDING), lambda: NOW, fresh_state())
        self.i = intent()
        self.deliver(self.i)
        self.session = panel_intent.forwarder_session(self.g.current(), 128000)
        self.authorized = panel_intent.forwarder_authorization(self.g, self.session)

    def deliver(self, i):
        self.delivered.append((i, panel_intent.sign(KEY, i)))

    def test_session_is_built_from_the_verified_intent(self):
        self.assertEqual(self.session, {"operationId": self.i["operationId"], "computerId": BINDING["computerId"],
                                        "generation": 3, "bootId": BINDING["bootId"],
                                        "models": {"foreground": FG, "small": SMALL}, "maxTokens": 128000})
        fw = panel_forwarder.Forwarder("https://gateway.example", lambda: None, self.session, lambda r: None,
                                       authorized=self.authorized)
        self.assertTrue(fw.is_authorized())

    def test_another_operation_does_not_authorize_this_forwarder(self):
        self.deliver(intent(operationId="44444444-2222-4333-8444-555555555555"))
        self.assertIs(self.authorized(), False)

    def test_changed_models_do_not_authorize_this_forwarder(self):
        for models in ({"foreground": FG, "small": "claude-sonnet-5-5"}, {"foreground": "claude-sonnet-5-5", "small": SMALL},
                       {"foreground": SMALL, "small": FG}):
            self.deliver(intent(models=models))
            self.assertIs(self.authorized(), False, models)

    def test_no_or_invalid_current_intent_does_not_authorize(self):
        self.delivered.append((self.i, panel_intent.sign(OTHER_KEY, self.i)))
        self.assertIs(self.authorized(), False)
        self.delivered.clear()
        self.assertIs(self.authorized(), False)

    def test_redelivering_the_same_operation_keeps_it_authorized(self):
        self.deliver(dict(self.i))
        self.assertIs(self.authorized(), True)


if __name__ == "__main__":
    unittest.main()
