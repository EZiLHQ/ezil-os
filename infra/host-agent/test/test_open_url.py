#!/usr/bin/env python3
"""Opening a loopback dev link in the AWS desktop's visible Chromium (worker/src/aws-open-url.ts):
  * desktop.open_url_valid: the shared vectors (worker/src/aws-open-url.vectors.json) and hostile
    inputs; percent_encode_strict pinned byte for byte to the Worker's percentEncodeStrict;
  * desktop.open_url: the exact argv (curl -q first, PUT to the loopback CDP, strictly encoded URL;
    then neko-switch-app.sh chromium), output discarded, each failure its own code;
  * the agent `open-url` op: closed fields, re-checked URL, replay refusal, refused while the desktop
    is stopping or not running, execs outside the agent lock, `browserOpenUrl` advertised;
  * the edge route POST /__ezil/control/open-url/<sha256>: gw1 + digest + framing + closed body, and
    a closed reply; then edge -> real agent -> inert exec end to end (no sockets, no runc, no browser).
Run: python3 -B -m unittest -v test_open_url   (from infra/host-agent/test)."""
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
sys.path.insert(0, HERE)
from ezil_host import agent as agentmod, desktop, edge  # noqa: E402
from test_ice import scratch  # noqa: E402

with open(os.path.join(HERE, "..", "..", "..", "worker", "src", "aws-open-url.vectors.json"), encoding="utf-8") as f:
    VECTORS = json.load(f)

KEY = b"k" * 32          # scratch()'s control.key
CID = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b"
LEASE = {"computerId": CID, "generation": 1, "leaseEpoch": 2}
URL = "http://localhost:3000/a$(id)?q='x'#"   # "$()" and "'" are legal URL bytes, and no shell ever sees them
CDP = "http://127.0.0.1:9222/json/new?"


def done(rc=0):
    return subprocess.CompletedProcess([], rc)


class Validator(unittest.TestCase):
    def test_shared_accept_vectors(self):
        for url in VECTORS["accept"]:
            with self.subTest(url=url):
                self.assertTrue(desktop.open_url_valid(url))

    def test_shared_refuse_vectors(self):
        for url in VECTORS["refuse"]:
            with self.subTest(url=url):
                self.assertFalse(desktop.open_url_valid(url))

    def test_3000_and_3002_are_allowed_every_control_port_is_not(self):
        for port in (3000, 3002, 1024, 5173, 65535):
            self.assertTrue(desktop.open_url_valid(f"http://localhost:{port}/"), port)
        for port in (4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223, 47631, 1023, 65536, 0):
            self.assertFalse(desktop.open_url_valid(f"http://localhost:{port}/"), port)

    def test_hostile_strings_and_types(self):
        for bad in ("http://localhost:3000/\n", "http://localhost:3000/a\r\nX-Evil: 1", "http://localhost:3000/'$(id)'\"",
                    "http://localhost:3000/`id`", "http://localhost:3000/а", "http://localhost:3000/é",
                    "http://localhost:٣٠٠٠/", "http://localhost:3000/;\x00", "http://[::1]:3000/\x7f",
                    "http://localhost.evil.com:3000/", "http://127.0.0.1.nip.io:3000/", "http://169.254.169.254:3000/",
                    "http://user:pw@localhost:3000/", "http://localhost:3000//x", None, 3000, True, b"http://localhost:3000/",
                    ["http://localhost:3000/"]):
            with self.subTest(bad=bad):
                self.assertFalse(desktop.open_url_valid(bad))

    def test_length_bound(self):
        base = "http://localhost:3000/"
        self.assertTrue(desktop.open_url_valid(base + "a" * (2048 - len(base))))
        self.assertFalse(desktop.open_url_valid(base + "a" * (2049 - len(base))))

    def test_percent_encoding_matches_the_worker(self):
        for raw, want in VECTORS["encode"]:
            with self.subTest(raw=raw):
                self.assertEqual(desktop.percent_encode_strict(raw), want)


class OpenUrl(unittest.TestCase):
    def setUp(self):
        self.cfg = mock.Mock()
        self.calls = []
        self.results = []

    def fake_exec(self, cfg, argv, **kw):
        self.calls.append((list(argv), kw))
        r = self.results.pop(0) if self.results else done()
        if isinstance(r, BaseException):
            raise r
        return r

    def run_open(self, url=URL):
        with mock.patch.object(desktop, "exec_", side_effect=self.fake_exec), \
                mock.patch.object(desktop, "runc", side_effect=AssertionError("never a real runc")):
            return desktop.open_url(self.cfg, url)

    def test_exact_argv_output_discarded(self):
        self.assertEqual(self.run_open(), {"ok": True})
        enc = "http%3A%2F%2Flocalhost%3A3000%2Fa%24%28id%29%3Fq%3D%27x%27%23"
        self.assertEqual([c[0] for c in self.calls], [
            ["curl", "-q", "--fail", "--silent", "--max-time", "2", "--noproxy", "127.0.0.1", "--output", "/dev/null",
             "--request", "PUT", CDP + enc],
            ["/usr/local/bin/neko-switch-app.sh", "chromium"],
        ])
        for _, kw in self.calls:
            self.assertEqual((kw["stdin"], kw["stdout"], kw["stderr"]),
                             (subprocess.DEVNULL, subprocess.DEVNULL, subprocess.DEVNULL))
            self.assertNotIn("capture_output", kw)
        self.assertEqual([kw["timeout"] for _, kw in self.calls], [4, 3])
        self.assertRegex(self.calls[0][0][-1][len(CDP):], r"\A[A-Za-z0-9%._~-]+\Z")

    def test_open_failures_never_raise_and_skip_the_switch(self):
        for r in (done(22), done(7), subprocess.TimeoutExpired("runc", 4), OSError("no runc")):
            with self.subTest(r=r):
                self.calls, self.results = [], [r]
                self.assertEqual(self.run_open(), {"ok": False, "error": "browser_open_failed"})
                self.assertEqual(len(self.calls), 1)

    def test_switch_failures(self):
        for r in (done(1), subprocess.TimeoutExpired("runc", 3), OSError("gone")):
            with self.subTest(r=r):
                self.calls, self.results = [], [done(), r]
                self.assertEqual(self.run_open(), {"ok": False, "error": "focus_switch_failed"})
                self.assertEqual(len(self.calls), 2)

    def test_an_invalid_url_never_execs(self):
        for bad in ("http://localhost:9222/json/new", "http://localhost:3000/`id`", "http://evil.com:3000/", None):
            self.assertEqual(self.run_open(bad), {"ok": False, "error": "open_url_invalid"})
        self.assertEqual(self.calls, [])

    def test_the_encoded_charset_guard(self):
        with mock.patch.object(desktop, "percent_encode_strict", return_value="a b"):
            with self.assertRaises(ValueError):
                desktop.open_url_argv("http://localhost:3000/")


class AgentOp(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.a = agentmod.Agent(self.cfg, dict(LEASE), log=lambda _: None)
        self.seq = 0
        self.opened = []
        state = mock.patch.object(self.a, "_desktop_state", return_value="running")
        self.state = state.start()
        self.addCleanup(state.stop)
        opener = mock.patch.object(desktop, "open_url", side_effect=self.fake_open)
        opener.start()
        self.addCleanup(opener.stop)
        self.answer = {"ok": True}

    def fake_open(self, cfg, url):
        self.opened.append((url, self.a.lock.locked()))
        return self.answer

    def send(self, url=URL, seq=None, **extra):
        self.seq += 1
        msg = {"op": "open-url", "leaseEpoch": 2, "ts": time.time(), "seq": self.seq if seq is None else seq,
               "url": url, **extra}
        msg["mac"] = agentmod.sign(self.a.key, msg)
        return self.a.handle(json.dumps(msg).encode())

    def test_opens_outside_the_lock(self):
        self.assertEqual(self.send(), {"ok": True})
        self.assertEqual(self.opened, [(URL, False)])

    def test_the_host_code_is_passed_back(self):
        for code in ("browser_open_failed", "focus_switch_failed"):
            self.answer = {"ok": False, "error": code}
            self.assertEqual(self.send(), {"ok": False, "error": code})

    def test_closed_fields_and_a_rechecked_url(self):
        self.assertEqual(self.send(app="chromium"), {"ok": False, "error": "open_url_invalid"})
        for bad in ("http://localhost.evil.com:3000/", "http://localhost:8181/", "http://localhost:3000/\n", None, 5):
            self.assertEqual(self.send(bad), {"ok": False, "error": "open_url_invalid"})
        self.assertEqual(self.opened, [])

    def test_bad_mac_and_replay(self):
        msg = {"op": "open-url", "leaseEpoch": 2, "ts": time.time(), "seq": 99, "url": URL, "mac": "0" * 64}
        self.assertEqual(self.a.handle(json.dumps(msg).encode()), {"ok": False, "error": "bad_mac"})
        self.assertEqual(self.send(seq=5), {"ok": True})
        self.assertEqual(self.send(seq=5), {"ok": False, "error": "replayed"})
        self.assertEqual(len(self.opened), 1)

    def test_refused_while_stopping_quiesced_restarting_or_not_running(self):
        for marker in agentmod.DESKTOP_DOWN_MARKERS:
            with self.subTest(marker=marker):
                path = os.path.join(self.cfg.runDir, marker)
                with open(path, "w") as f:
                    f.write("1\n")
                self.assertEqual(self.send(), {"ok": False, "error": "desktop_unavailable"})
                os.unlink(path)
        self.a.restart_request = True
        self.assertEqual(self.send(), {"ok": False, "error": "desktop_unavailable"})
        self.a.restart_request = False
        self.a.stop_request = {"kind": "stop", "warn": 0, "reason": "x"}
        self.assertEqual(self.send(), {"ok": False, "error": "desktop_unavailable"})
        self.a.stop_request = None
        self.state.return_value = "absent"
        self.assertEqual(self.send(), {"ok": False, "error": "desktop_unavailable"})
        self.assertEqual(self.opened, [])
        self.state.return_value = "running"
        self.assertEqual(self.send(), {"ok": True})    # positive control: the same agent opens once clear

    def test_status_advertises_browser_open_url(self):
        with mock.patch.object(self.a, "_desktop_unit", return_value="active"):
            self.assertIs(self.a._desktop_status(time.time())["browserOpenUrl"], True)

    def test_unknown_ops_are_still_refused(self):
        self.seq += 1
        msg = {"op": "open-urls", "leaseEpoch": 2, "ts": time.time(), "seq": self.seq, "url": URL}
        msg["mac"] = agentmod.sign(self.a.key, msg)
        self.assertEqual(self.a.handle(json.dumps(msg).encode()), {"ok": False, "error": "unknown_op"})


def gw(method, path, ts, key=KEY):
    payload = edge.gateway_payload(LEASE, ts, method, path)
    return f"gw1.{ts}.{hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()}"


class Client:
    """In-memory connection for Edge.handle (run-offline.py forbids sockets)."""

    def __init__(self, data):
        self._in, self.out = data, b""

    def settimeout(self, _):
        pass

    def recv(self, n):
        chunk, self._in = self._in[:n], self._in[n:]
        return chunk

    def sendall(self, data):
        self.out += data


def body_of(url=URL, **over):
    return json.dumps({"v": 1, "url": url, **over}, separators=(",", ":")).encode()


class EdgeRoute(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.now = int(time.time())
        self.seq = mock.Mock()
        self.seq.send.return_value = {"ok": True}
        self.edge = edge.Edge(self.cfg, dict(LEASE), KEY, sequencer=self.seq, clock=lambda: self.now, log=lambda m: None)

    def post(self, data, digest=None, method="POST", headers=None, path=None, key=KEY, tail=b""):
        path = path or "/__ezil/control/open-url/" + (digest or hashlib.sha256(data).hexdigest())
        lines = [f"{method} {path} HTTP/1.1", "Host: origin.example"]
        lines += headers if headers is not None else [f"x-ezil-gw: {gw(method, path.split('?', 1)[0], self.now, key)}",
                                                      f"Content-Length: {len(data)}"]
        client = Client(("\r\n".join(lines) + "\r\n\r\n").encode() + data + tail)
        self.edge.handle(client)
        head, _, payload = client.out.partition(b"\r\n\r\n")
        return int(head.split(b" ", 2)[1]), json.loads(payload)

    def open_calls(self):
        return [c for c in self.seq.send.call_args_list if c.args[:1] == ("open-url",)]

    def test_signed_delivery_reaches_the_agent_once(self):
        self.assertEqual(self.post(body_of()), (200, {"ok": True}))
        self.assertEqual([(c.args, c.kwargs) for c in self.open_calls()], [(("open-url",), {"url": URL})])

    def test_gw_signature_and_digest_are_required(self):
        data = body_of()
        self.assertEqual(self.post(data, key=b"x" * 32)[0], 401)
        self.assertEqual(self.post(data, headers=[f"Content-Length: {len(data)}"])[0], 401)
        self.assertEqual(self.post(data, digest="0" * 64), (400, {"ok": False, "error": "open_url_digest_mismatch"}))
        other = body_of("http://localhost:3001/")
        self.assertEqual(self.post(other, digest=hashlib.sha256(data).hexdigest())[1]["error"], "open_url_digest_mismatch")
        self.assertEqual(self.open_calls(), [])
        self.assertEqual(self.post(data)[0], 200)        # positive control

    def test_framing(self):
        data = body_of()
        path = "/__ezil/control/open-url/" + hashlib.sha256(data).hexdigest()
        sig = f"x-ezil-gw: {gw('POST', path, self.now)}"
        self.assertEqual(self.post(data, method="GET", headers=[f"x-ezil-gw: {gw('GET', path, self.now)}"])[0], 404)
        self.assertEqual(self.post(data, path=path + "?x=1")[0], 404)
        for headers in ([sig, "Transfer-Encoding: chunked"], [sig, "Content-Length: 0"], [sig, "Content-Length: 4097"],
                        [sig, "Content-Length: 01"], [sig]):
            with self.subTest(headers=headers):
                self.assertEqual(self.post(data, headers=headers), (400, {"ok": False, "error": "open_url_invalid"}))
        self.assertEqual(self.post(data, tail=b"GET / HTTP/1.1\r\n\r\n"), (400, {"ok": False, "error": "open_url_invalid"}))
        self.assertEqual(self.open_calls(), [])

    def test_closed_body(self):
        bad = [body_of(app="chromium"), body_of(v=True), body_of(v="1"), body_of(v=2),
               b'{"v":1,"url":"http://localhost:3000/","url":"http://localhost:3001/"}',
               json.dumps({"url": URL}).encode(), b"[1]", b"\xff", b"{",
               body_of("http://localhost.evil.com:3000/"), body_of("http://127.0.0.1.nip.io:3000/"),
               body_of("http://169.254.169.254/"), body_of("http://localhost:9222/json/new"),
               body_of("http://localhost:3000/`id`"), body_of("http://localhost:3000/\n"), body_of("http://localhost:3000/é")]
        for data in bad:
            with self.subTest(data=data):
                self.assertEqual(self.post(data), (400, {"ok": False, "error": "open_url_invalid"}))
        self.assertEqual(self.open_calls(), [])

    def test_reply_is_closed(self):
        cases = [({"ok": True, "detail": "x", "url": URL}, (200, {"ok": True})),
                 ({"ok": False, "error": "focus_switch_failed", "detail": "stderr"}, (409, {"ok": False, "error": "focus_switch_failed"})),
                 ({"ok": False, "error": "browser_open_failed"}, (409, {"ok": False, "error": "browser_open_failed"})),
                 ({"ok": False, "error": "desktop_unavailable"}, (409, {"ok": False, "error": "desktop_unavailable"})),
                 ({"ok": False, "error": "unknown_op"}, (503, {"ok": False, "error": "agent_unavailable"})),
                 ({"ok": False, "error": "internal", "detail": "KeyError"}, (503, {"ok": False, "error": "agent_unavailable"})),
                 ({}, (503, {"ok": False, "error": "agent_unavailable"})),
                 (OSError("socket"), (503, {"ok": False, "error": "agent_unavailable"})),
                 (ValueError("json"), (503, {"ok": False, "error": "agent_unavailable"})),
                 (["ok"], (503, {"ok": False, "error": "agent_unavailable"}))]
        for reply, want in cases:
            with self.subTest(reply=reply):
                if isinstance(reply, BaseException):
                    self.seq.send.side_effect, self.seq.send.return_value = reply, None
                else:
                    self.seq.send.side_effect, self.seq.send.return_value = None, reply
                self.assertEqual(self.post(body_of()), want)

    def test_status_passes_browser_open_url(self):
        self.seq.send.return_value = {"ok": True, "configured": True, "browserOpenUrl": True, "secret": "x"}
        with mock.patch.object(edge, "_reply") as reply:
            self.edge._agent(None, "desktop_status")
        status = reply.call_args.args[2]
        self.assertIs(status["browserOpenUrl"], True)
        self.assertNotIn("secret", status)


class EndToEnd(unittest.TestCase):
    """The edge's Sequencer replaced by an in-process call into a REAL agent (signed, seq'd); only
    the container exec is fake. Proves the bytes the Worker sends become exactly this argv."""

    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.agent = agentmod.Agent(self.cfg, dict(LEASE), log=lambda _: None)
        self.now = int(time.time())
        agent = self.agent

        class InProcess(edge.Sequencer):
            def _send_once(self, msg):
                msg["mac"] = agentmod.sign(self.key, msg)
                return agent.handle(json.dumps(msg).encode())
        seq = InProcess(self.cfg, dict(LEASE), KEY, clock=time.time, log=lambda m: None)
        self.edge = edge.Edge(self.cfg, dict(LEASE), KEY, sequencer=seq, clock=lambda: self.now, log=lambda m: None)
        self.argv = []
        for target, kw in ((desktop, {"exec_": mock.Mock(side_effect=lambda cfg, argv, **k: self.argv.append(argv) or done())}),
                           (desktop, {"runc": mock.Mock(side_effect=AssertionError("never a real runc"))}),
                           (self.agent, {"_desktop_state": mock.Mock(return_value="running")})):
            p = mock.patch.multiple(target, **kw)
            p.start()
            self.addCleanup(p.stop)

    def test_worker_bytes_to_argv(self):
        data = body_of()   # exactly worker/src/aws-open-url.ts openUrlDeliveryBody (JSON.stringify, no spaces)
        path = "/__ezil/control/open-url/" + hashlib.sha256(data).hexdigest()
        lines = [f"POST {path} HTTP/1.1", f"x-ezil-gw: {gw('POST', path, self.now)}", f"Content-Length: {len(data)}"]
        client = Client(("\r\n".join(lines) + "\r\n\r\n").encode() + data)
        self.edge.handle(client)
        self.assertTrue(client.out.startswith(b"HTTP/1.1 200 "), client.out)
        self.assertEqual(self.argv[-2:], [
            ["curl", "-q", "--fail", "--silent", "--max-time", "2", "--noproxy", "127.0.0.1", "--output", "/dev/null",
             "--request", "PUT", CDP + desktop.percent_encode_strict(URL)],
            ["/usr/local/bin/neko-switch-app.sh", "chromium"]])


if __name__ == "__main__":
    unittest.main()
