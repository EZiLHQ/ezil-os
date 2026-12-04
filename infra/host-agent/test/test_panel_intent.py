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
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import panel_intent  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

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


def gate(delivered, key=KEY, clock=lambda: NOW):
    return panel_intent.IntentGate(lambda: delivered, lambda: key, dict(BINDING), clock)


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
        self.assertEqual(g.authorize("claude-opus-5-5")["operationId"], i["operationId"])
        g.authorize("claude-haiku-5-5")
        self.assertEqual(code(lambda: g.authorize("claude-opus-5-5")), "panel_intent_exhausted")
        self.assertEqual(code(lambda: g.authorize("claude-opus-5-5")), "panel_intent_exhausted")

    def test_a_new_operation_starts_its_own_count(self):
        delivered = []
        g = panel_intent.IntentGate(lambda: delivered[-1], lambda: KEY, dict(BINDING), lambda: NOW)
        first = intent(maxLaunches=1)
        delivered.append((first, panel_intent.sign(KEY, first)))
        g.authorize()
        self.assertEqual(code(g.authorize), "panel_intent_exhausted")
        second = intent(maxLaunches=1, operationId="22222222-2222-4333-8444-555555555555")
        delivered.append((second, panel_intent.sign(KEY, second)))
        self.assertEqual(g.authorize()["operationId"], second["operationId"])

    def test_model_outside_the_intent_is_refused_without_consuming(self):
        i = intent(maxLaunches=1)
        g = gate((i, panel_intent.sign(KEY, i)))
        self.assertEqual(code(lambda: g.authorize("claude-fable-5-1")), "panel_intent_model")
        self.assertEqual(g.authorize("claude-opus-5-5")["operationId"], i["operationId"])

    def test_expiry_during_a_session_refuses_new_launches(self):
        now = [NOW]
        i = intent(notAfter=NOW + 10_000)
        g = gate((i, panel_intent.sign(KEY, i)), clock=lambda: now[0])
        g.authorize()
        now[0] = NOW + 10_000
        self.assertEqual(code(g.authorize), "panel_intent_expired")
        self.assertIsNone(g.current())

    def test_current_view_consumes_nothing_and_hides_invalid_intents(self):
        i = intent(maxLaunches=1)
        g = gate((i, panel_intent.sign(KEY, i)))
        for _ in range(3):
            self.assertEqual(g.current()["operationId"], i["operationId"])
        g.authorize()
        self.assertIsNone(gate((i, panel_intent.sign(OTHER_KEY, i))).current())
        self.assertIsNone(gate(None).current())


if __name__ == "__main__":
    unittest.main()
