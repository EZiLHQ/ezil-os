#!/usr/bin/env python3
"""Unprivileged tests for the managed Codex panel's owner intent (`ci1`, codex_intent.py) and its delivery
(edge.py `POST /__ezil/control/codex-intent/<sha256>`), against docs/MANAGED-CODEX-PANEL-CONTRACT.md §6:
  * the §6 canonical JSON and ci1 MAC reproduce; the pi1 MAC of the same JSON never verifies as ci1;
  * a pi1 intent or body never opens Codex (bad MAC or malformed on the codex route), and a ci1 body never
    opens Claude (the panel-intent route refuses it);
  * a claude-* model, another boot/epoch/generation/computer, an expired or not-yet-valid intent, a re-signed
    operation, more than 64 launches and a window over 1 h are each refused with their exact code;
  * the gate counts launches in its own file, refuses other models and operations, and has no probe budget;
  * the delivered body is kept verbatim (the grant request re-sends it).
Run: python3 -m unittest -v test_codex_intent   (from infra/host-agent/test)."""
import copy
import hashlib
import hmac
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import codex_intent, config, edge, panel_intent, panel_intent_store  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

# §6 vectors.
KEY = bytes.fromhex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
INTENT = {"v": 1, "operationId": "6c81fb63-0000-4000-8000-000000000001",
          "ownerUserId": "6c81fb63-0000-4000-8000-0000000000aa", "computerId": "6c81fb63-0000-4000-8000-0000000000cc",
          "generation": 3, "leaseEpoch": 7, "bootId": "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d",
          "models": ["gpt-6.1-sol"], "maxLaunches": 8, "notBefore": 1796650000000, "notAfter": 1796651800000}
CANONICAL = ('{"bootId":"0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d","computerId":"6c81fb63-0000-4000-8000-0000000000cc",'
             '"generation":3,"leaseEpoch":7,"maxLaunches":8,"models":["gpt-6.1-sol"],"notAfter":1796651800000,'
             '"notBefore":1796650000000,"operationId":"6c81fb63-0000-4000-8000-000000000001",'
             '"ownerUserId":"6c81fb63-0000-4000-8000-0000000000aa","v":1}')
CI1_MAC = "a24e51c6d717f55b8991e97b02cebef13192f76566a748ad15793c47952f9016"
PI1_MAC = "1e8dd98c4f8bc387b0c34f5c55e496ab1f3193f5a645fc68a222b7b009ba8cb6"
GRANT_BODY_SHA = "23395092d18d1c8727a633dd2fcf99fd58c208448991da593328f0422725c0f1"
NOW_S = 1796650100
NOW = NOW_S * 1000
LEASE = {"computerId": INTENT["computerId"], "generation": 3, "leaseEpoch": 7}
BOOT = INTENT["bootId"]
BINDING = {**LEASE, "bootId": BOOT}
OP2 = "6c81fb63-0000-4000-8000-000000000002"


def intent(**over):
    i = copy.deepcopy(INTENT)
    i.update(over)
    return i


def body(i=None, mac=None, key=KEY):
    """The Worker's delivery body: json sort_keys, no spaces (the §6 grant body form)."""
    i = intent() if i is None else i
    m = codex_intent.sign(key, i) if mac is None else mac
    return json.dumps({"v": 1, "intent": i, "mac": m}, sort_keys=True, separators=(",", ":")).encode()


def gw(method, path, ts=NOW_S, key=KEY, binding=LEASE):
    payload = edge.gateway_payload(binding, ts, method, path)
    return f"gw1.{ts}.{hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()}"


class Client:
    """In-memory client connection for Edge.handle (as test_panel_intent_store)."""

    def __init__(self, data):
        self._in, self.out = data, b""

    def settimeout(self, _):
        pass

    def recv(self, n):
        chunk, self._in = self._in[:n], self._in[n:]
        return chunk

    def sendall(self, data):
        self.out += data


class Vectors(unittest.TestCase):
    def test_canonical_and_ci1_mac_reproduce(self):
        self.assertEqual(codex_intent.canonical(INTENT).decode(), CANONICAL)
        self.assertEqual(codex_intent.sign(KEY, INTENT), CI1_MAC)
        self.assertEqual(panel_intent.sign(KEY, INTENT), PI1_MAC, "the pi1 MAC of the same JSON (§6)")
        self.assertEqual(hashlib.sha256(body()).hexdigest(), GRANT_BODY_SHA)
        self.assertEqual(codex_intent.verify(intent(), CI1_MAC, KEY, BINDING, NOW), INTENT)

    def test_the_pi1_mac_of_the_same_json_does_not_verify(self):
        with self.assertRaises(Refused) as e:
            codex_intent.verify(intent(), PI1_MAC, KEY, BINDING, NOW)
        self.assertEqual(e.exception.code, "codex_intent_bad_mac")


def refused(i, mac=None, binding=BINDING, now=NOW, key=KEY):
    try:
        codex_intent.verify(i, codex_intent.sign(KEY, i) if mac is None else mac, key, binding, now)
    except Refused as e:
        return e.code
    return None


class Verify(unittest.TestCase):
    def test_claude_models_are_refused_even_when_signed(self):
        for models in (["claude-opus-5-5"], ["gpt-6.1-sol", "claude-haiku-5-5"]):
            self.assertEqual(refused(intent(models=models)), "codex_intent_malformed", models)

    def test_models_must_be_a_list_of_one_to_four_unique_aliases(self):
        for models in ([], ["a", "b", "c", "d", "e"], ["gpt-6.1-sol", "gpt-6.1-sol"], "gpt-6.1-sol",
                       {"foreground": "gpt-6.1-sol", "small": "gpt-6.1-sol"}, ["GPT"], ["-x"], ["a" * 65], [1]):
            self.assertEqual(refused(intent(models=models)), "codex_intent_malformed", models)
        self.assertIsNone(refused(intent(models=["gpt-6.1-sol", "gpt-6-astra", "a.b", "c_d"])))

    def test_another_computer_generation_epoch_or_boot_is_refused(self):
        for k, v in (("computerId", "6c81fb63-0000-4000-8000-0000000000dd"), ("generation", 4), ("leaseEpoch", 8),
                     ("bootId", "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5e")):
            self.assertEqual(refused(intent(), binding={**BINDING, k: v}), "codex_intent_other_computer", k)

    def test_window(self):
        self.assertEqual(refused(intent(), now=INTENT["notAfter"]), "codex_intent_expired")
        self.assertEqual(refused(intent(), now=INTENT["notBefore"] - panel_intent.SKEW_MS - 1),
                         "codex_intent_not_yet_valid")
        self.assertIsNone(refused(intent(), now=INTENT["notBefore"] - panel_intent.SKEW_MS))
        nb = INTENT["notBefore"]
        self.assertEqual(refused(intent(notAfter=nb + 3_600_001), now=nb), "codex_intent_malformed", "window over 1 h")
        self.assertIsNone(refused(intent(notAfter=nb + 3_600_000), now=nb))
        self.assertEqual(refused(intent(notAfter=nb), now=nb), "codex_intent_malformed")

    def test_launch_bounds(self):
        self.assertEqual(refused(intent(maxLaunches=65)), "codex_intent_malformed")
        self.assertEqual(refused(intent(maxLaunches=0)), "codex_intent_malformed")
        self.assertIsNone(refused(intent(maxLaunches=64)))

    def test_integers_are_safe_non_negative_ints_and_v_is_the_integer_one(self):
        self.assertEqual(refused(intent(generation=2 ** 53), binding={**BINDING, "generation": 2 ** 53}),
                         "codex_intent_malformed")
        for k, v in (("generation", True), ("leaseEpoch", -1), ("maxLaunches", 8.0), ("v", True), ("v", 2)):
            self.assertEqual(refused(intent(**{k: v})), "codex_intent_malformed", (k, v))

    def test_shape_and_key(self):
        self.assertEqual(refused({**intent(), "extra": 1}), "codex_intent_malformed")
        self.assertEqual(refused(intent(), mac="A" * 64), "codex_intent_malformed")
        self.assertEqual(refused(intent(), key=b"short"), "codex_intent_no_key")
        self.assertEqual(refused(intent(operationId="not-a-uuid")), "codex_intent_malformed")


class Gate(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-codex-intent-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.delivered = (intent(maxLaunches=2), None)

    def gate(self):
        def source():
            i, mac = self.delivered
            return (i, codex_intent.sign(KEY, i) if mac is None else mac) if i is not None else None
        return codex_intent.gate(source, lambda: KEY, dict(BINDING), lambda: NOW, self.tmp)

    def test_launches_are_counted_in_their_own_file_and_exhaust(self):
        g = self.gate()
        self.assertEqual(g.remaining(g.current()), (2, panel_intent.PROBE_LAUNCHES))
        g.authorize("gpt-6.1-sol", operation_id=INTENT["operationId"])
        g.authorize("gpt-6.1-sol")
        self.assertEqual(os.listdir(self.tmp), ["codex-launches.json"])
        with self.assertRaises(Refused) as e:
            g.authorize("gpt-6.1-sol")
        self.assertEqual(e.exception.code, "codex_intent_exhausted")
        self.assertEqual(g.remaining(g.current())[0], 0)

    def test_other_model_operation_probe_or_no_intent_is_refused_before_anything_is_consumed(self):
        g = self.gate()
        for kw, code in (({"model": "gpt-other"}, "codex_intent_model"),
                         ({"model": "gpt-6.1-sol", "operation_id": OP2}, "codex_intent_other_operation"),
                         ({"model": "gpt-6.1-sol", "probe": True}, "codex_not_authorized")):
            with self.assertRaises(Refused) as e:
                g.authorize(**kw)
            self.assertEqual(e.exception.code, code)
        self.assertEqual(os.listdir(self.tmp), [])
        self.delivered = (None, None)
        with self.assertRaises(Refused) as e:
            g.authorize("gpt-6.1-sol")
        self.assertEqual(e.exception.code, "codex_not_authorized")

    def test_a_pi1_mac_never_passes_the_gate(self):
        self.delivered = (intent(), PI1_MAC)
        g = self.gate()
        self.assertIsNone(g.current())
        with self.assertRaises(Refused) as e:
            g.authorize("gpt-6.1-sol")
        self.assertEqual(e.exception.code, "codex_intent_bad_mac")


class Delivery(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-codex-intent-store-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.run_dir = os.path.join(self.tmp, "run")
        os.mkdir(self.run_dir, 0o700)
        os.mkdir(os.path.join(self.tmp, "state"), 0o700)
        self.cfg = config.Config(stateDir=os.path.join(self.tmp, "state"), runDir=self.run_dir)
        self.now_s = NOW_S
        self.edge = edge.Edge(self.cfg, LEASE, KEY, sequencer=mock.Mock(), clock=lambda: self.now_s,
                              log=lambda m: None, boot_id=lambda: BOOT)

    def post(self, data, route="codex-intent", digest=None):
        path = f"/__ezil/control/{route}/" + (digest or hashlib.sha256(data).hexdigest())
        lines = [f"POST {path} HTTP/1.1", "Host: origin.example", f"x-ezil-gw: {gw('POST', path)}",
                 f"Content-Length: {len(data)}"]
        client = Client(("\r\n".join(lines) + "\r\n\r\n").encode() + data)
        self.edge.handle(client)
        head, _, payload = client.out.partition(b"\r\n\r\n")
        return int(head.split(b" ", 2)[1]), json.loads(payload)

    def store_file(self):
        return os.path.join(self.run_dir, codex_intent.STORE_DIR, panel_intent_store.STORE_FILE)

    def test_the_section_6_body_is_stored_privately_with_its_bytes_verbatim(self):
        data = body()
        self.assertEqual(hashlib.sha256(data).hexdigest(), GRANT_BODY_SHA)
        status, reply = self.post(data)
        self.assertEqual((status, reply), (200, {"ok": True, "state": "stored", "operationId": INTENT["operationId"],
                                                 "notAfter": INTENT["notAfter"]}))
        self.assertNotIn(CI1_MAC, json.dumps(reply))
        st = os.lstat(self.store_file())
        self.assertEqual((stat.S_IMODE(st.st_mode), st.st_uid), (0o600, os.geteuid()))
        dst = os.lstat(os.path.dirname(self.store_file()))
        self.assertEqual((stat.S_IMODE(dst.st_mode), dst.st_uid), (0o700, os.geteuid()))
        self.assertEqual(codex_intent.load(self.run_dir), (INTENT, CI1_MAC))
        self.assertEqual(codex_intent.load_body(self.run_dir), data)
        self.assertEqual(self.post(data), (200, {"ok": True, "state": "unchanged", "operationId": INTENT["operationId"],
                                                 "notAfter": INTENT["notAfter"]}))
        # The Claude panel's store is untouched: a ci1 delivery never becomes a pi1 intent.
        self.assertIsNone(panel_intent_store.load(self.run_dir))
        g = codex_intent.gate(codex_intent.stored_source(self.run_dir), lambda: KEY, dict(BINDING), lambda: NOW,
                              codex_intent.state_dir(self.cfg))
        self.assertEqual(g.authorize("gpt-6.1-sol")["operationId"], INTENT["operationId"])

    def test_a_pi1_body_never_opens_codex_and_a_ci1_body_never_opens_claude(self):
        pi1_mac_body = body(mac=PI1_MAC)
        self.assertEqual(self.post(pi1_mac_body), (409, {"ok": False, "error": "codex_intent_bad_mac"}))
        pi1 = intent(models={"foreground": "claude-opus-5-5", "small": "claude-haiku-5-5"})
        pi1_body = json.dumps({"v": 1, "intent": pi1, "mac": panel_intent.sign(KEY, pi1)}).encode()
        self.assertEqual(self.post(pi1_body), (409, {"ok": False, "error": "codex_intent_bad_mac"}))
        self.assertEqual(self.post(body(i=pi1)), (409, {"ok": False, "error": "codex_intent_malformed"}),
                         "a pi1 models object signed under ci1 is still malformed")
        self.assertFalse(os.path.exists(self.store_file()))
        self.assertEqual(self.post(body(), route="panel-intent"), (409, {"ok": False, "error": "panel_intent_bad_mac"}))
        self.assertIsNone(panel_intent_store.load(self.run_dir))

    def test_each_refusal_has_its_exact_code_and_stores_nothing(self):
        nb = INTENT["notBefore"]
        cases = (
            (intent(models=["claude-opus-5-5"]), "codex_intent_malformed"),
            (intent(bootId="0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5e"), "codex_intent_other_computer"),
            (intent(leaseEpoch=8), "codex_intent_other_computer"),
            (intent(generation=4), "codex_intent_other_computer"),
            (intent(computerId="6c81fb63-0000-4000-8000-0000000000dd"), "codex_intent_other_computer"),
            (intent(notBefore=NOW - 3_600_000, notAfter=NOW), "codex_intent_expired"),
            (intent(notBefore=NOW + 60_000, notAfter=NOW + 120_000), "codex_intent_not_yet_valid"),
            (intent(maxLaunches=65), "codex_intent_malformed"),
            (intent(notAfter=nb + 3_600_001), "codex_intent_malformed"),
        )
        for i, code in cases:
            self.assertEqual(self.post(body(i)), (409, {"ok": False, "error": code}), code)
        self.assertFalse(os.path.exists(self.store_file()))
        self.assertEqual(self.post(body(), digest="0" * 64), (400, {"ok": False, "error": "codex_intent_digest_mismatch"}))
        self.assertEqual(self.post(b"{}"), (409, {"ok": False, "error": "codex_intent_body_invalid"}))

    def test_a_re_signed_operation_is_refused_and_a_newer_one_replaces_it(self):
        self.assertEqual(self.post(body())[0], 200)
        wider = intent(maxLaunches=64)
        self.assertEqual(self.post(body(wider)), (409, {"ok": False, "error": "codex_intent_replayed"}))
        self.assertEqual(codex_intent.load(self.run_dir)[0]["maxLaunches"], 8)
        newer = intent(operationId=OP2, notBefore=INTENT["notBefore"] + 1)
        self.assertEqual(self.post(body(newer))[1]["state"], "stored")
        self.assertEqual(codex_intent.load(self.run_dir)[0]["operationId"], OP2)
        self.assertEqual(codex_intent.load_body(self.run_dir), body(newer))
        self.assertEqual(self.post(body())[1]["error"], "codex_intent_replayed")


if __name__ == "__main__":
    unittest.main()
