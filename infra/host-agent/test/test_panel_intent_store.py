#!/usr/bin/env python3
"""Unprivileged tests for delivering the managed panel's owner intent over the control path
(edge.py `POST /__ezil/control/panel-intent/<sha256>`, panel_intent_store.py):
  * a gw1-signed delivery of a valid `pi1` intent is stored atomically in runDir
    (root-owned 0700 dir, 0600 file, outside the guest-visible runDir/panel tree), and an
    IntentGate on the stored source authorizes a launch with it;
  * no or a bad gw1 header, a body that does not hash to the signed digest, chunking, an
    oversized or malformed body, a forged MAC, another computer/generation/epoch/boot, an
    expired intent, a replayed or re-signed intent for a seen operation, and a stale older
    operation are all refused, and nothing is stored or replaced;
  * a symlinked or loosened store directory is refused, never followed.
Run: python3 -m unittest -v test_panel_intent_store   (from infra/host-agent/test)."""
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
from ezil_host import config, edge, panel_channel, panel_intent, panel_intent_store  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

KEY = b"k" * 32
OTHER_KEY = b"x" * 32
NOW_S = 1_800_000_000
NOW = NOW_S * 1000
CID = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
BOOT = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f"
LEASE = {"computerId": CID, "generation": 3, "leaseEpoch": 7}
BINDING = {**LEASE, "bootId": BOOT}
FG, SMALL = "claude-opus-5-5", "claude-haiku-5-5"
OP1 = "11111111-2222-4333-8444-555555555555"
OP2 = "22222222-3333-4444-8555-666666666666"


def intent(**over):
    i = {"v": 1, "operationId": OP1, "ownerUserId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", **BINDING,
         "models": {"foreground": FG, "small": SMALL}, "maxLaunches": 2,
         "notBefore": NOW - 1000, "notAfter": NOW + 600_000}
    i.update(over)
    return i


def body(i=None, mac=None, key=KEY, **extra):
    i = intent() if i is None else i
    return json.dumps({"v": 1, "intent": i, "mac": panel_intent.sign(key, i) if mac is None else mac, **extra}).encode()


def gw(method, path, ts=NOW_S, key=KEY, binding=LEASE):
    payload = edge.gateway_payload(binding, ts, method, path)
    return f"gw1.{ts}.{hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()}"


class Client:
    """An in-memory client connection for Edge.handle: the request bytes in, the reply out.
    (run-offline.py forbids real sockets; this path only uses settimeout, recv and sendall.)"""

    def __init__(self, data):
        self._in, self.out = data, b""

    def settimeout(self, _):
        pass

    def recv(self, n):
        chunk, self._in = self._in[:n], self._in[n:]
        return chunk

    def sendall(self, data):
        self.out += data


class Rig(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-panel-intent-store-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.run_dir = os.path.join(self.tmp, "run")
        self.state = os.path.join(self.tmp, "state")
        os.mkdir(self.run_dir, 0o700)
        os.mkdir(self.state, 0o700)
        self.cfg = config.Config(stateDir=self.state, runDir=self.run_dir)
        self.seq = mock.Mock()
        self.edge = edge.Edge(self.cfg, LEASE, KEY, sequencer=self.seq, clock=lambda: NOW_S,
                              log=lambda m: None, boot_id=lambda: BOOT)

    def post(self, data, digest=None, headers=None, path=None, method="POST"):
        path = path or "/__ezil/control/panel-intent/" + (digest or hashlib.sha256(data).hexdigest())
        lines = [f"{method} {path} HTTP/1.1", "Host: origin.example"]
        lines += headers if headers is not None else [f"x-ezil-gw: {gw(method, path.split('?', 1)[0])}",
                                                      f"Content-Length: {len(data)}"]
        client = Client(("\r\n".join(lines) + "\r\n\r\n").encode() + data)
        self.edge.handle(client)
        head, _, payload = client.out.partition(b"\r\n\r\n")
        return int(head.split(b" ", 2)[1]), json.loads(payload)

    def store_file(self):
        return os.path.join(self.run_dir, panel_intent_store.STORE_DIR, panel_intent_store.STORE_FILE)

    def stored(self):
        return panel_intent_store.load(self.run_dir)

    def gate(self):
        return panel_intent.IntentGate(panel_intent_store.stored_source(self.run_dir), lambda: KEY, dict(BINDING),
                                       lambda: NOW, self.state)


class Delivery(Rig):
    def test_valid_delivery_is_stored_privately_and_authorizes_a_launch(self):
        status, reply = self.post(body())
        self.assertEqual((status, reply), (200, {"ok": True, "state": "stored", "operationId": OP1,
                                                 "notAfter": NOW + 600_000}))
        self.assertNotIn("mac", json.dumps(reply))
        st = os.lstat(self.store_file())
        self.assertTrue(stat.S_ISREG(st.st_mode))
        self.assertEqual((stat.S_IMODE(st.st_mode), st.st_uid), (0o600, os.geteuid()))
        dst = os.lstat(os.path.dirname(self.store_file()))
        self.assertEqual((stat.S_IMODE(dst.st_mode), dst.st_uid), (0o700, os.geteuid()))
        self.assertEqual(self.stored(), (intent(), panel_intent.sign(KEY, intent())))
        self.assertEqual(self.gate().authorize(FG)["operationId"], OP1)
        self.assertEqual(os.listdir(os.path.dirname(self.store_file())), [panel_intent_store.STORE_FILE])

    def test_store_is_outside_the_guest_visible_panel_tree(self):
        self.post(body())
        session = mock.Mock(computerId=CID, generation=3, bootId=BOOT)
        guest = os.path.realpath(panel_channel.socket_dir(self.run_dir, session))
        top = os.path.realpath(os.path.join(self.run_dir, "panel"))
        store = os.path.realpath(self.store_file())
        self.assertFalse(store.startswith(top + os.sep) or store.startswith(guest + os.sep))

    def test_identical_redelivery_is_idempotent(self):
        self.assertEqual(self.post(body())[0], 200)
        before = os.stat(self.store_file()).st_ino
        status, reply = self.post(body())
        self.assertEqual((status, reply["state"]), (200, "unchanged"))
        self.assertEqual(os.stat(self.store_file()).st_ino, before)

    def test_resigned_intent_for_a_seen_operation_is_refused(self):
        self.post(body())
        for i in (intent(notAfter=NOW + 900_000), intent(maxLaunches=64), intent(models={"foreground": FG, "small": FG + "x"})):
            self.assertEqual(self.post(body(i)), (409, {"ok": False, "error": "panel_intent_replayed"}))
        self.assertEqual(self.stored()[0], intent())

    def test_a_newer_operation_replaces_the_current_one_and_revokes_the_forwarder(self):
        self.post(body())
        session = panel_intent.forwarder_session(intent(), 4096)
        authorized = panel_intent.forwarder_authorization(self.gate(), session)
        self.assertTrue(authorized())
        newer = intent(operationId=OP2, notBefore=NOW)
        self.assertEqual(self.post(body(newer))[1]["state"], "stored")
        self.assertEqual(self.stored()[0]["operationId"], OP2)
        self.assertFalse(authorized())
        # The older operation can never come back.
        self.assertEqual(self.post(body())[1]["error"], "panel_intent_replayed")

    def test_an_older_operation_never_replaces_a_newer_live_one(self):
        self.post(body(intent(operationId=OP2, notBefore=NOW)))
        self.assertEqual(self.post(body(intent(notBefore=NOW - 5000))), (409, {"ok": False, "error": "panel_intent_stale"}))
        self.assertEqual(self.stored()[0]["operationId"], OP2)


class Refusals(Rig):
    def assert_nothing_stored(self):
        self.assertFalse(os.path.exists(self.store_file()))

    def test_missing_or_bad_gw1_is_401_before_any_body_is_read(self):
        data = body()
        path = "/__ezil/control/panel-intent/" + hashlib.sha256(data).hexdigest()
        for header in ([], [f"x-ezil-gw: {gw('POST', path, key=OTHER_KEY)}"], [f"x-ezil-gw: {gw('POST', path, ts=NOW_S - 600)}"],
                       [f"x-ezil-gw: {gw('POST', path, binding={**LEASE, 'leaseEpoch': 8})}"],
                       [f"x-ezil-gw: {gw('POST', '/__ezil/control/panel-intent/' + '0' * 64)}"]):
            status, reply = self.post(data, headers=[*header, f"Content-Length: {len(data)}"])
            self.assertEqual(status, 401, header)
        self.assert_nothing_stored()

    def test_body_must_hash_to_the_signed_digest(self):
        data = body()
        self.assertEqual(self.post(data, digest="0" * 64), (400, {"ok": False, "error": "panel_intent_digest_mismatch"}))
        self.assert_nothing_stored()

    def test_framing_refusals(self):
        data = body()
        path = "/__ezil/control/panel-intent/" + hashlib.sha256(data).hexdigest()
        h = f"x-ezil-gw: {gw('POST', path)}"
        for headers in ([h], [h, "Transfer-Encoding: chunked"], [h, "Content-Length: 0"], [h, "Content-Length: 4097"],
                        [h, f"Content-Length: {len(data)}", f"Content-Length: {len(data)}"]):
            self.assertEqual(self.post(data, headers=headers)[0], 400, headers)
        query = path + "?x=1"
        self.assertEqual(self.post(data, path=query, headers=[f"x-ezil-gw: {gw('POST', path)}",
                                                              f"Content-Length: {len(data)}"])[0], 404)
        self.assertEqual(self.post(b"", path=path, method="GET",
                                   headers=[f"x-ezil-gw: {gw('GET', path)}"])[0], 404)
        self.assert_nothing_stored()

    def test_malformed_bodies_are_refused(self):
        good = json.loads(body())
        for data in (b"not json", b"[]", json.dumps({**good, "extra": 1}).encode(), json.dumps({**good, "v": True}).encode(),
                     json.dumps({**good, "v": 2}).encode(), json.dumps({"intent": good["intent"], "mac": good["mac"]}).encode()):
            self.assertEqual(self.post(data), (409, {"ok": False, "error": "panel_intent_body_invalid"}), data)
        self.assert_nothing_stored()

    def test_forged_or_tampered_intents_are_refused(self):
        signed = intent()
        mac = panel_intent.sign(KEY, signed)
        widened = copy.deepcopy(signed)
        widened["maxLaunches"] = 64
        cases = [(body(mac=panel_intent.sign(OTHER_KEY, signed)), "panel_intent_bad_mac"),
                 (body(widened, mac=mac), "panel_intent_bad_mac"),
                 (body(mac="0" * 64), "panel_intent_bad_mac"),
                 (body(mac=mac.upper()), "panel_intent_malformed"),
                 (body(intent(models={"foreground": "gpt-5", "small": SMALL})), "panel_intent_malformed")]
        for data, code in cases:
            self.assertEqual(self.post(data), (409, {"ok": False, "error": code}))
        self.assert_nothing_stored()

    def test_intents_for_another_computer_generation_epoch_or_boot_are_refused(self):
        for k, v in (("computerId", "1c8e7f3b-2d4a-4b6c-9d8e-1f2a3b4c5d6e"), ("generation", 4), ("leaseEpoch", 8),
                     ("bootId", "7a2d3e4f-5b6c-4d7e-9f80-1b2c3d4e5f60")):
            self.assertEqual(self.post(body(intent(**{k: v}))), (409, {"ok": False, "error": "panel_intent_other_computer"}), k)
        self.assert_nothing_stored()

    def test_expired_and_not_yet_valid_intents_are_refused(self):
        self.assertEqual(self.post(body(intent(notBefore=NOW - 700_000, notAfter=NOW - 1)))[1]["error"], "panel_intent_expired")
        self.assertEqual(self.post(body(intent(notBefore=NOW + 60_000, notAfter=NOW + 600_000)))[1]["error"],
                         "panel_intent_not_yet_valid")
        self.assert_nothing_stored()

    def test_a_symlinked_store_directory_is_refused_never_followed(self):
        elsewhere = os.path.join(self.tmp, "elsewhere")
        os.mkdir(elsewhere, 0o700)
        os.symlink(elsewhere, os.path.join(self.run_dir, panel_intent_store.STORE_DIR))
        self.assertEqual(self.post(body()), (409, {"ok": False, "error": "panel_intent_store_invalid"}))
        self.assertEqual(os.listdir(elsewhere), [])
        self.assertIsNone(self.stored())

    def test_a_loosened_store_directory_or_file_is_refused(self):
        os.mkdir(os.path.join(self.run_dir, panel_intent_store.STORE_DIR), 0o755)
        os.chmod(os.path.join(self.run_dir, panel_intent_store.STORE_DIR), 0o755)
        self.assertEqual(self.post(body()), (409, {"ok": False, "error": "panel_intent_store_invalid"}))
        os.chmod(os.path.join(self.run_dir, panel_intent_store.STORE_DIR), 0o700)
        target = os.path.join(self.tmp, "target.json")
        with open(target, "w") as f:
            f.write("{}")
        os.symlink(target, self.store_file())
        self.assertEqual(self.post(body()), (409, {"ok": False, "error": "panel_intent_store_invalid"}))
        self.assertIsNone(self.stored())

    def test_parse_body_is_strict(self):
        for raw in (None, "str", b"", b"x" * (panel_intent_store.MAX_BODY + 1)):
            with self.assertRaises(Refused):
                panel_intent_store.parse_body(raw)


if __name__ == "__main__":
    unittest.main(verbosity=1)
