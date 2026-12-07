#!/usr/bin/env python3
"""Offline unit tests for the Codex panel's grant source (codex_grant.py). A loopback stub Gateway and temp dirs only:
  * one exchange per grant: Bearer ezs_ credential, exactly {policyId, subjectToken}, POST /v1/token/exchange;
  * the grant is reused until less than REFRESH_MS is left, then exchanged again (grants live at most 5 minutes);
    a longer answer is cut to 5 minutes; a renewed subject token is read at the next exchange;
  * a refused, malformed or failed exchange answers the current grant while it lasts, else None, and is retried
    only after RETRY_MS; concurrent callers share one exchange;
  * nothing secret is logged; only https (or http to 127.0.0.1) origins;
  * fixture_inputs reads only root-owned 0600 files in a 0700 directory, never through a link.
Run: python3 -m unittest discover -s infra/host-agent/test -p test_codex_grant.py -v"""
import http.server
import json
import os
import shutil
import socketserver
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import codex_forwarder, codex_grant as cg  # noqa: E402

CRED = "ezs_" + "C" * 43
POLICY = "11111111-2222-4333-8444-555555555555"
SUBJECT = "eyJhbGciOiJFUzI1NiJ9.synthetic.subject"
T0 = 1_800_000_000_000


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")


class Stub:
    """Loopback /v1/token/exchange: records requests, answers from self.answer(n) -> (status, doc)."""

    def __init__(self):
        self.requests, self.lock, self.gate = [], threading.Lock(), None
        stub = self
        self.answer = lambda n: (201, {"token_type": "Bearer", "access_token": f"ezg_{n:043d}",
                                       "grant_id": "g", "expires_at": iso(stub.clock() + 300_000)})
        self.clock = lambda: T0

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                if stub.gate is not None:
                    stub.gate.wait(5)
                with stub.lock:
                    stub.requests.append({"path": self.path, "auth": self.headers.get("authorization"),
                                          "body": json.loads(body)})
                    status, doc = stub.answer(len(stub.requests))
                data = json.dumps(doc).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self.server = S(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ExchangeSourceTest(unittest.TestCase):
    def setUp(self):
        self.stub = Stub()
        self.now = [T0]
        self.stub.clock = lambda: self.now[0]
        self.logs = []
        self.subject = [SUBJECT]
        self.src = cg.ExchangeSource(self.stub.origin, lambda: CRED, lambda: POLICY, lambda: self.subject[0],
                                     clock=lambda: self.now[0], log=self.logs.append)

    def tearDown(self):
        self.stub.close()

    def test_exchange_shape_reuse_and_refresh(self):
        g1 = self.src()
        self.assertEqual(g1, ("ezg_" + "1".zfill(43), T0 + 300_000))
        self.assertTrue(codex_forwarder.GRANT_RE.fullmatch(g1[0]))
        self.assertEqual(self.stub.requests, [{"path": "/v1/token/exchange", "auth": f"Bearer {CRED}",
                                               "body": {"policyId": POLICY, "subjectToken": SUBJECT}}])
        self.now[0] = T0 + 300_000 - cg.REFRESH_MS - 1
        self.assertEqual(self.src(), g1)
        self.assertEqual(len(self.stub.requests), 1)
        self.subject[0] = SUBJECT + ".renewed"
        self.now[0] = T0 + 300_000 - cg.REFRESH_MS
        g2 = self.src()
        self.assertEqual(g2[0], "ezg_" + "2".zfill(43))
        self.assertEqual(self.stub.requests[1]["body"]["subjectToken"], SUBJECT + ".renewed")

    def test_longer_answer_is_cut_to_five_minutes(self):
        self.stub.answer = lambda n: (201, {"access_token": "ezg_" + "x" * 43, "expires_at": iso(T0 + 3_600_000)})
        self.assertEqual(self.src()[1], T0 + cg.MAX_GRANT_MS)

    def test_refusal_keeps_current_grant_then_none_and_retries_later(self):
        g1 = self.src()
        self.stub.answer = lambda n: (403, {"error": {"code": "delegation_forbidden", "message": "x"}})
        self.now[0] = T0 + 300_000 - 30_000
        self.assertEqual(self.src(), g1)                       # still more than 5 s left
        self.assertEqual(len(self.stub.requests), 2)
        self.assertEqual(self.src(), g1)                       # within RETRY_MS: no second refused call
        self.assertEqual(len(self.stub.requests), 2)
        self.now[0] = T0 + 300_000 - 4_000                     # too close to expiry for the forwarder
        self.assertIsNone(self.src())
        self.assertEqual(len(self.stub.requests), 3)
        self.assertIn("exchange refused: status=403 code=delegation_forbidden", self.logs)

    def test_malformed_answers_and_bad_inputs_give_none(self):
        for answer in [(201, {"access_token": "ezs_" + "x" * 43, "expires_at": iso(T0 + 1)}),
                       (201, {"access_token": "ezg_short", "expires_at": iso(T0 + 300_000)}),
                       (201, {"access_token": "ezg_" + "x" * 43, "expires_at": "tomorrow"}),
                       (201, {"access_token": "ezg_" + "x" * 43, "expires_at": "2027-01-15T08:00:00"}),
                       (201, {"access_token": "ezg_" + "x" * 43, "expires_at": iso(T0 + 3_000)}),
                       (200, {"access_token": "ezg_" + "x" * 43, "expires_at": iso(T0 + 300_000)}),
                       (401, ["not", "an", "object"])]:
            self.stub.answer = lambda n, a=answer: a
            src = cg.ExchangeSource(self.stub.origin, lambda: CRED, lambda: POLICY, lambda: SUBJECT,
                                    clock=lambda: T0, log=self.logs.append)
            self.assertIsNone(src(), answer)
        n = len(self.stub.requests)
        for cred, policy, subject in [("ezs_short", POLICY, SUBJECT), (CRED, "not-a-uuid", SUBJECT),
                                      (CRED, POLICY, ""), (CRED, POLICY, "a b"), (CRED, POLICY, None),
                                      (CRED, POLICY, "x" * (cg.SUBJECT_TOKEN_MAX + 1))]:
            src = cg.ExchangeSource(self.stub.origin, lambda c=cred: c, lambda p=policy: p, lambda s=subject: s,
                                    clock=lambda: T0, log=self.logs.append)
            self.assertIsNone(src())
        raising = cg.ExchangeSource(self.stub.origin, lambda: 1 / 0, lambda: POLICY, lambda: SUBJECT, clock=lambda: T0,
                                    log=self.logs.append)
        self.assertIsNone(raising())
        self.assertEqual(len(self.stub.requests), n)            # bad inputs never reach the Gateway

    def test_unreachable_gateway_is_none(self):
        self.stub.close()
        self.assertIsNone(self.src())
        self.assertTrue(any(m.startswith("exchange failed: ") for m in self.logs))

    def test_concurrent_callers_share_one_exchange(self):
        self.stub.gate = threading.Event()
        out = []
        threads = [threading.Thread(target=lambda: out.append(self.src())) for _ in range(6)]
        for t in threads:
            t.start()
        self.stub.gate.set()
        for t in threads:
            t.join(10)
        self.assertEqual(len(self.stub.requests), 1)
        self.assertEqual(len(set(out)), 1)

    def test_nothing_secret_is_logged(self):
        g = self.src()
        self.stub.answer = lambda n: (403, {"error": {"code": "delegation_forbidden"}})
        self.now[0] = T0 + 299_000
        self.src()
        text = "\n".join(self.logs)
        for secret in (CRED, SUBJECT, POLICY, g[0]):
            self.assertNotIn(secret, text)

    def test_origin_rules(self):
        for bad in ["http://gateway.example", "https://u:p@ai-staging.ezil.work", "https://ai-staging.ezil.work/v1",
                    "https://ai-staging.ezil.work?x=1", "ftp://ai-staging.ezil.work", "ai-staging.ezil.work"]:
            with self.assertRaises(ValueError, msg=bad):
                cg.ExchangeSource(bad, lambda: CRED, lambda: POLICY, lambda: SUBJECT)
        self.assertEqual(cg.check_origin("https://ai-staging.ezil.work/"), "https://ai-staging.ezil.work")


class FixtureInputsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.dir = os.path.join(self.tmp, "codex-fixture")
        os.mkdir(self.dir, 0o700)
        for name, value in (("credential", CRED), ("policy", POLICY), ("subject-token", SUBJECT)):
            self.put(name, value)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def put(self, name, value, mode=0o600):
        path = os.path.join(self.dir, name)
        fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
        os.write(fd, (value + "\n").encode())
        os.fchmod(fd, mode)
        os.close(fd)
        os.replace(path + ".tmp", path)

    def read(self):
        return tuple(f() for f in cg.fixture_inputs(self.dir))

    def test_reads_private_files_and_renewals(self):
        self.assertEqual(self.read(), (CRED, POLICY, SUBJECT))
        self.put("subject-token", SUBJECT + ".renewed")
        self.assertEqual(self.read()[2], SUBJECT + ".renewed")

    def test_refuses_loose_modes_links_and_missing(self):
        self.put("credential", CRED, mode=0o640)
        self.assertIsNone(self.read()[0])
        self.put("credential", CRED)
        os.unlink(os.path.join(self.dir, "policy"))
        os.symlink(os.path.join(self.tmp, "elsewhere"), os.path.join(self.dir, "policy"))
        with open(os.path.join(self.tmp, "elsewhere"), "w") as f:
            f.write(POLICY)
        os.chmod(os.path.join(self.tmp, "elsewhere"), 0o600)
        self.assertIsNone(self.read()[1])
        os.unlink(os.path.join(self.dir, "subject-token"))
        self.assertEqual(self.read(), (CRED, None, None))
        os.chmod(self.dir, 0o755)
        self.assertEqual(self.read(), (None, None, None))
        os.chmod(self.dir, 0o700)
        link = os.path.join(self.tmp, "link")
        os.symlink(self.dir, link)
        self.assertEqual(tuple(f() for f in cg.fixture_inputs(link)), (None, None, None))

    def test_feeds_exchange_source(self):
        stub = Stub()
        try:
            src = cg.ExchangeSource(stub.origin, *cg.fixture_inputs(self.dir), clock=lambda: T0, log=lambda m: None)
            self.assertIsNotNone(src())
            self.assertEqual(stub.requests[0]["auth"], f"Bearer {CRED}")
            self.assertEqual(stub.requests[0]["body"], {"policyId": POLICY, "subjectToken": SUBJECT})
        finally:
            stub.close()


# Contract §6 grant vector.
V_KEY = bytes(range(32))
V_INTENT = {"v": 1, "operationId": "6c81fb63-0000-4000-8000-000000000001",
            "ownerUserId": "6c81fb63-0000-4000-8000-0000000000aa", "computerId": "6c81fb63-0000-4000-8000-0000000000cc",
            "generation": 3, "leaseEpoch": 7, "bootId": "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d",
            "models": ["gpt-6.1-sol"], "maxLaunches": 8, "notBefore": 1796650000000, "notAfter": 1796651800000}
V_MAC = "a24e51c6d717f55b8991e97b02cebef13192f76566a748ad15793c47952f9016"
V_BODY = json.dumps({"intent": V_INTENT, "mac": V_MAC, "v": 1}, sort_keys=True, separators=(",", ":")).encode()
V_TS = 1796650100
V_SIG = "v1=cd9ab9354a94d10dc5c53486b8b04caa23f481c1709ac36e1a70a759b524fef2"
V_IDENTITY = ("6c81fb63-0000-4000-8000-0000000000cc", 3, 7)
URL = "https://app.example.org/api/compute/aws/codex-grant"
G1, G2 = "ezg_" + "A" * 43, "ezg_" + "B" * 43


class AppRenewalSourceTest(unittest.TestCase):
    """The production grant_provider: the stored ci1 body, POSTed verbatim to the app and signed per §4."""

    def setUp(self):
        self.now_ms, self.wall, self.mono = V_TS * 1000, V_TS, 0.0
        self.body = V_BODY
        self.calls, self.answers, self.logs, self.slept = [], [], [], []

    def http(self, method, url, body=None, headers=None, timeout=None, **kw):
        self.calls.append({"method": method, "url": url, "body": body, "headers": dict(headers), "timeout": timeout})
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def sleep(self, s):
        self.slept.append(s)
        self.mono += s

    def source(self, **kw):
        return cg.AppRenewalSource(URL, V_KEY, V_IDENTITY, lambda: self.body, clock=lambda: self.now_ms,
                                   wall=lambda: self.wall, monotonic=lambda: self.mono, sleep=self.sleep,
                                   http_request=self.http, log=self.logs.append, **kw)

    def ok(self, grant=G1, expires_in=300_000):
        return 200, json.dumps({"grant": grant, "expiresAt": self.now_ms + expires_in}).encode()

    def test_the_section_6_vector_body_and_signature(self):
        self.assertEqual(cg.hashlib.sha256(V_BODY).hexdigest(),
                         "23395092d18d1c8727a633dd2fcf99fd58c208448991da593328f0422725c0f1")
        self.answers = [self.ok()]
        self.assertEqual(self.source()(), (G1, self.now_ms + 300_000))
        call = self.calls[0]
        self.assertEqual((call["method"], call["url"], call["body"]), ("POST", URL, V_BODY))
        h = call["headers"]
        self.assertEqual(h["X-Ezil-Signature"], V_SIG)
        self.assertEqual((h["X-Ezil-Computer-Id"], h["X-Ezil-Generation"], h["X-Ezil-Lease-Epoch"], h["X-Ezil-Timestamp"]),
                         ("6c81fb63-0000-4000-8000-0000000000cc", "3", "7", "1796650100"))
        self.assertEqual(h["Content-Type"], "application/json")

    def test_cached_in_memory_and_renewed_with_under_a_minute_left(self):
        src = self.source()
        self.answers = [self.ok(G1, 300_000), self.ok(G2, 300_000)]
        self.assertEqual(src()[0], G1)
        self.now_ms += 240_000
        self.wall += 240
        self.assertEqual(src()[0], G1, "60 s left: still cached")
        self.assertEqual(len(self.calls), 1)
        self.now_ms += 1
        self.assertEqual(src()[0], G2)
        self.assertEqual(len(self.calls), 2)
        self.assertNotEqual(self.calls[0]["headers"]["X-Ezil-Signature"], self.calls[1]["headers"]["X-Ezil-Signature"],
                            "re-signed with the new timestamp")
        self.assertEqual(self.calls[1]["body"], V_BODY)

    def test_another_stored_body_never_reuses_the_grant(self):
        src = self.source()
        self.answers = [self.ok(G1), self.ok(G2)]
        self.assertEqual(src()[0], G1)
        other = dict(V_INTENT, operationId="6c81fb63-0000-4000-8000-000000000002")
        self.body = json.dumps({"intent": other, "mac": "0" * 64, "v": 1}, sort_keys=True, separators=(",", ":")).encode()
        self.assertEqual(src()[0], G2)
        self.body = None
        self.assertIsNone(src())
        self.assertEqual(len(self.calls), 2, "no stored body: no request")

    def test_expiry_is_capped_by_five_minutes_and_the_intent_window(self):
        self.answers = [self.ok(G1, 3_600_000)]
        self.assertEqual(self.source()()[1], self.now_ms + 300_000)
        self.now_ms = V_INTENT["notAfter"] - 120_000
        self.answers = [self.ok(G1, 300_000)]
        self.assertEqual(self.source()()[1], V_INTENT["notAfter"])

    def test_refusals_map_to_none_with_fixed_code_logs_and_a_cooldown(self):
        for status, err, logged in ((401, {"error": "bad_signature"}, "status=401 code=-"),
                                    (403, {"error": "not_owner"}, "status=403 code=not_owner"),
                                    (403, {"error": "codex_intent_invalid"}, "status=403 code=codex_intent_invalid"),
                                    (409, {"error": "computer_changed"}, "status=409 code=computer_changed"),
                                    (404, {"error": "codex_grant_disabled"}, "status=404 code=codex_grant_disabled"),
                                    (502, {"error": "gateway_refused", "code": "delegation_forbidden"},
                                     "status=502 code=gateway_refused gateway=delegation_forbidden")):
            self.calls, self.logs = [], []
            src = self.source()
            self.answers = [(status, json.dumps(err).encode())]
            self.assertIsNone(src(), status)
            self.assertEqual(len(self.calls), 1, "not retried")
            self.assertIn(f"app grant refused: {logged}", self.logs)
            self.assertIsNone(src(), "cooldown: no second request")
            self.assertEqual(len(self.calls), 1)
            self.now_ms += cg.RETRY_MS
            self.answers = [self.ok()]
            self.assertEqual(src()[0], G1)

    def test_transport_errors_and_503_are_retried_within_the_budget(self):
        self.answers = [OSError("refused"), (503, b'{"error":"owner_token_unavailable"}'), self.ok()]
        self.assertEqual(self.source()()[0], G1)
        self.assertEqual(len(self.calls), 3)
        self.assertLessEqual(sum(self.slept), cg.APP_RETRY_SECONDS)
        self.calls, self.slept = [], []
        self.answers = [(503, b'{"error":"gateway_unavailable"}')] * 20
        self.assertIsNone(self.source()())
        self.assertLessEqual(sum(self.slept), cg.APP_RETRY_SECONDS)
        self.assertIn("app grant: retries exhausted", self.logs)

    def test_a_malformed_or_expiring_answer_is_none(self):
        for raw in (b"not json", b'{"grant":"ezs_x","expiresAt":1}', json.dumps({"grant": G1, "expiresAt": "1"}).encode(),
                    json.dumps({"grant": G1, "expiresAt": self.now_ms + 1000}).encode()):
            self.answers = [(200, raw)]
            self.assertIsNone(self.source()(), raw)

    def test_nothing_secret_is_logged(self):
        self.answers = [self.ok(), (401, b'{"error":"bad"}')]
        src = self.source()
        src()
        self.now_ms += 299_000
        src()
        text = "\n".join(self.logs)
        for secret in (G1, V_MAC, V_SIG, V_SIG[3:], V_KEY.hex(), V_BODY.decode()):
            self.assertNotIn(secret, text)

    def test_the_endpoint_is_the_enrolled_app_origin(self):
        from ezil_host import config
        cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        cfg["enrollUrl"] = "https://app.example.org/api/compute/aws/enroll"
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        cfg["stateDir"] = tmp
        lease = {"computerId": V_IDENTITY[0], "generation": 3, "leaseEpoch": 7}
        self.assertEqual(cg.grant_endpoint(cfg, lease), URL)
        with self.assertRaises(ValueError):
            cg.AppRenewalSource("http://app.example.org/x", V_KEY, V_IDENTITY, lambda: None)


if __name__ == "__main__":
    unittest.main()
