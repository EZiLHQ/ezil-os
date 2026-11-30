#!/usr/bin/env python3
"""The staging Profile Builder's private browser route through the host edge.

The real Edge and agent on loopback in front of a stub sidecar: only a gw1-verified POST whose body
hashes to the signed digest reaches the sidecar, on its one fixed path, with this boot's runDir
capability as the only credential; nothing the caller sends besides the body crosses; it never
counts as presence; a non-staging host has no capability and answers 404; anything the sidecar
answers outside a bounded 200/401 JSON object is 503. Also desktop.browser_env's per-boot
capability and staging-only origin.
Run: python3 -m unittest -v test_edge_browser   (from infra/host-agent/test)."""
import hashlib
import json
import os
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
sys.path.insert(0, HERE)
from ezil_host import agent as agentmod, config, desktop, edge, pool  # noqa: E402
from test_edge import KEY, LEASE, gw_header, raw  # noqa: E402
from test_ice import scratch, spec_env  # noqa: E402

STAGE_ENROLL = "https://os-staging.ezil.work/api/internal/computers/enroll"
BODY = json.dumps({"binding": "a" * 64, "action": {"kind": "open_profile_builder"},
                   "requestId": "11111111-2222-4333-8444-555555555555"}, separators=(",", ":")).encode()


class Sidecar:
    """A stub sidecar: records each raw request and answers with `answer` (raw bytes)."""

    def __init__(self, answer=None):
        payload = json.dumps({"ok": True, "observed": "profile_builder"}).encode()
        self.answer = answer or (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                                 + str(len(payload)).encode() + b"\r\n\r\n" + payload)
        self.requests = []
        self.s = socket.socket()
        self.s.bind(("127.0.0.1", 0))
        self.s.listen(8)
        self.port = self.s.getsockname()[1]
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while True:
            try:
                c, _ = self.s.accept()
            except OSError:
                return
            c.settimeout(2)
            buf = b""
            try:
                while b"\r\n\r\n" not in buf:
                    buf += c.recv(8192)
                head, rest = buf.split(b"\r\n\r\n", 1)
                n = int(head.lower().split(b"content-length:", 1)[1].split(b"\r\n", 1)[0])
                while len(rest) < n:
                    rest += c.recv(8192)
                self.requests.append((head.decode("latin-1"), rest))
                c.sendall(self.answer)
            except (OSError, ValueError, IndexError):
                pass
            finally:
                c.close()

    def close(self):
        try:
            self.s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.s.close()


class BrowserEnv(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-browser-env-")
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(runDir=os.path.join(self.tmp, "run"), dataMount=os.path.join(self.tmp, "data"))
        os.makedirs(self.cfg.runDir, mode=0o700)

    def test_staging_host_gets_a_fresh_private_capability_per_boot_and_only_the_stage_origin(self):
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        first = desktop.browser_env(self.cfg)
        path = os.path.join(self.cfg.runDir, desktop.BROWSER_CAPABILITY)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertRegex(first["EZIL_WORKER_BROWSER_MCP_TOKEN"], r"^[A-Za-z0-9_-]{43}$")
        self.assertEqual(first["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], "https://universe-staging.ezil.work")
        self.assertEqual(first["EZIL_WORKER_BROWSER_CONTROL"], "", "generic control stays closed on AWS")
        self.assertEqual(desktop.read_browser_capability(self.cfg), first["EZIL_WORKER_BROWSER_MCP_TOKEN"])
        second = desktop.browser_env(self.cfg)
        self.assertNotEqual(first["EZIL_WORKER_BROWSER_MCP_TOKEN"], second["EZIL_WORKER_BROWSER_MCP_TOKEN"])
        self.assertEqual(desktop.read_browser_capability(self.cfg), second["EZIL_WORKER_BROWSER_MCP_TOKEN"])

    def test_any_other_app_empties_the_env_and_removes_a_stale_capability(self):
        cap = os.path.join(self.cfg.runDir, desktop.BROWSER_CAPABILITY)
        for url in (None, "https://os.ezil.work/api/compute/aws/enroll", "https://os-staging.ezil.work.evil.org/x",
                    "http://os-staging.ezil.work/x", "https://os-staging.ezil.work:8443/x",
                    "https://user@os-staging.ezil.work/x", "https://os-staging.ezil.work/x?y=1"):
            with self.subTest(url=url):
                self.cfg.update(enrollUrl=STAGE_ENROLL)
                desktop.browser_env(self.cfg)
                self.cfg.update(enrollUrl=url)
                self.assertEqual(desktop.browser_env(self.cfg), desktop.BROWSER_ENV_OFF)
                self.assertFalse(os.path.exists(cap))
                self.assertIsNone(desktop.read_browser_capability(self.cfg))

    def test_a_pool_hosts_app_origin_decides_not_the_baked_enroll_url(self):
        cap = os.path.join(self.cfg.runDir, desktop.BROWSER_CAPABILITY)
        self.cfg.update(enrollUrl="https://os.ezil.work/api/compute/aws/enroll")      # shared AMI baked for prod
        self.assertTrue(desktop.browser_env(self.cfg, "https://os-staging.ezil.work")["EZIL_WORKER_BROWSER_MCP_TOKEN"])
        self.assertTrue(os.path.exists(cap))
        self.cfg.update(enrollUrl=STAGE_ENROLL)                                       # baked staging, prod pool
        self.assertEqual(desktop.browser_env(self.cfg, "https://os.ezil.work"), desktop.BROWSER_ENV_OFF)
        self.assertFalse(os.path.exists(cap))

    def test_a_non_desktop_spec_never_gets_a_capability(self):
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        desktop.browser_env(self.cfg)
        self.assertEqual(desktop.browser_env(self.cfg, staged=False), desktop.BROWSER_ENV_OFF)
        self.assertIsNone(desktop.read_browser_capability(self.cfg))

    def test_malformed_capability_is_never_presented(self):
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        with open(os.path.join(self.cfg.runDir, desktop.BROWSER_CAPABILITY), "wb") as f:
            f.write(b"short")
        self.assertIsNone(desktop.read_browser_capability(self.cfg))


class SpecWiring(unittest.TestCase):
    """The capability reaches exactly the container spec it was written for."""

    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        self.cap = os.path.join(self.cfg.runDir, desktop.BROWSER_CAPABILITY)

    def test_a_computers_desktop_spec_carries_the_file_capability(self):
        desktop.build_spec(self.cfg, dict(LEASE), "desktop")
        env, keys = spec_env(self.cfg)
        for k in desktop.BROWSER_ENV_OFF:
            self.assertEqual(keys.count(k), 1, k)
        self.assertEqual(env["EZIL_WORKER_BROWSER_MCP_TOKEN"], desktop.read_browser_capability(self.cfg))
        self.assertEqual(env["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], desktop.BROWSER_STAGE_ORIGIN)
        self.assertEqual(env["EZIL_WORKER_BROWSER_CONTROL"], "")

    def test_warm_and_shell_specs_get_none(self):
        for lease, mode in (({"generation": 1, "leaseEpoch": 0}, "desktop"), (dict(LEASE), "shell")):
            with self.subTest(mode=mode):
                desktop.browser_env(self.cfg)
                desktop.build_spec(self.cfg, lease, mode)
                env, _ = spec_env(self.cfg)
                self.assertEqual(env["EZIL_WORKER_BROWSER_MCP_TOKEN"], "")
                self.assertFalse(os.path.exists(self.cap))

    def test_pool_run_desktop_builds_with_the_pool_records_app_origin(self):
        self.cfg.update(enrollUrl="https://os.ezil.work/api/compute/aws/enroll")
        record = {"phase": "switched", "claim": dict(LEASE), "appOrigin": "https://os-staging.ezil.work",
                  "sessionReadyReported": True}
        relay = {"expiresAt": 1}
        with mock.patch.object(pool, "session_record", return_value=record), \
                mock.patch.object(pool.guard, "require_stamp"), mock.patch.object(pool, "timing"), \
                mock.patch.object(pool, "wait_ready"), mock.patch.object(desktop, "state", return_value="stopped"), \
                mock.patch.object(desktop, "wait_desktop_config", return_value=relay), \
                mock.patch.object(desktop, "write_ice_state"), mock.patch.object(desktop, "read_ice_state", return_value="applied"), \
                mock.patch.object(desktop, "run", return_value=0), mock.patch.object(desktop, "build_spec") as build:
            pool.run_desktop(self.cfg, dict(LEASE), detach=True)
        self.assertEqual(build.call_args.kwargs["app_origin"], "https://os-staging.ezil.work")


class EdgeBrowser(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-edge-browser-")
        state, run = os.path.join(self.tmp, "state"), os.path.join(self.tmp, "run")
        os.makedirs(state, mode=0o700)
        os.makedirs(run, mode=0o700)
        with open(os.path.join(state, "control.key"), "wb") as f:
            f.write(KEY)
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(stateDir=state, runDir=run, dataMount=os.path.join(self.tmp, "data"), edgePort=0,
                        edgeBind="127.0.0.1", edgeUpstreamHost="127.0.0.1", enrollUrl=STAGE_ENROLL,
                        sandboxId="guac-a-b", zone="preview.example.org")
        self.token = desktop.browser_env(self.cfg)["EZIL_WORKER_BROWSER_MCP_TOKEN"]
        self.sidecar = Sidecar()
        port = mock.patch.object(edge, "BROWSER_SIDECAR_PORT", self.sidecar.port)
        port.start()
        self.addCleanup(port.stop)
        self.agent = agentmod.Agent(self.cfg, LEASE, log=lambda m: None)
        self.boot_presence = self.agent.last_presence
        self.agent_stop = threading.Event()
        threading.Thread(target=self.agent.serve, args=(self.agent_stop,), daemon=True).start()
        for _ in range(50):
            if os.path.exists(os.path.join(run, "control.sock")):
                break
            time.sleep(0.05)
        self.edge = edge.Edge(self.cfg, LEASE, KEY, log=lambda m: None)
        self.edge_stop = threading.Event()
        addr = {}
        threading.Thread(target=self.edge.serve, args=(self.edge_stop, lambda a: addr.setdefault("a", a)), daemon=True).start()
        for _ in range(50):
            if "a" in addr:
                break
            time.sleep(0.05)
        self.port = addr["a"][1]

    def tearDown(self):
        self.edge_stop.set()
        self.agent_stop.set()
        self.sidecar.close()
        time.sleep(0.7)   # the edge's accept loop polls its stop every 0.5 s; edgePort 0 still binds 18080
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def send(self, body=BODY, path=None, method="POST", headers=(), gw=None, length=True):
        path = path or "/__ezil/control/profile-browser/" + hashlib.sha256(body).hexdigest()
        h = [f"{method} {path} HTTP/1.1", "Host: c-x.origin.example.net",
             f"x-ezil-gw: {gw or gw_header(method, path.split('?')[0])}", *headers]
        if length:
            h.append(f"Content-Length: {len(body)}")
        return raw(self.port, ("\r\n".join(h) + "\r\n\r\n").encode() + body)

    def test_verified_request_reaches_only_the_fixed_sidecar_path_with_this_boots_capability(self):
        out = self.send(headers=["Authorization: Bearer " + "x" * 43, "Cookie: s=1", "X-Forwarded-For: 1.2.3.4"])
        self.assertTrue(out.startswith(b"HTTP/1.1 200"), out[:80])
        self.assertEqual(json.loads(out.split(b"\r\n\r\n", 1)[1]), {"ok": True, "observed": "profile_builder"})
        [(head, body)] = self.sidecar.requests
        self.assertTrue(head.startswith("POST /internal/mcp-browser-observe HTTP/1.1\r\n"), head)
        self.assertEqual(body, BODY)
        lines = head.lower().split("\r\n")[1:]
        self.assertEqual(sorted(line.split(":", 1)[0] for line in lines),
                         ["authorization", "connection", "content-length", "content-type", "host"])
        self.assertIn("authorization: bearer " + self.token.lower(), lines)
        self.assertNotIn("x" * 43, head)
        self.assertEqual(self.agent.last_presence, self.boot_presence, "a browser read never renews the host")

    def test_unsigned_stale_or_foreign_epoch_reaches_nothing(self):
        path = "/__ezil/control/profile-browser/" + hashlib.sha256(BODY).hexdigest()
        for gw in ("gw1.1.abc", gw_header("POST", path, binding={**LEASE, "leaseEpoch": 1}),
                   gw_header("POST", path, binding={**LEASE, "generation": 2}),
                   gw_header("POST", path, ts=int(time.time()) - 200)):
            with self.subTest(gw=gw[:20]):
                self.assertTrue(self.send(gw=gw).startswith(b"HTTP/1.1 401"))
        self.assertEqual(self.sidecar.requests, [])

    def test_malformed_requests_reach_nothing(self):
        digest = hashlib.sha256(BODY).hexdigest()
        cases = [
            dict(path="/__ezil/control/profile-browser/" + "0" * 64),                       # digest mismatch
            dict(path=f"/__ezil/control/profile-browser/{digest}?x=1"),                     # query
            dict(method="PUT"),
            dict(length=False, headers=["Transfer-Encoding: chunked"]),
            dict(body=b"{" + b" " * 4096 + b"}"),                                           # over 4096
            dict(body=b""),
        ]
        for case in cases:
            with self.subTest(case=str(case)[:60]):
                out = self.send(**case)
                self.assertRegex(out[:12], rb"HTTP/1.1 (400|404)", out[:80])
        self.assertEqual(self.sidecar.requests, [])

    def test_sidecar_ports_are_still_never_proxied(self):
        for port in (9222, 9223):
            p = f"/__p/{port}/internal/mcp-browser-observe"
            self.assertTrue(self.send(path=p).startswith(b"HTTP/1.1 404"), p)
        self.assertEqual(self.sidecar.requests, [])

    def test_non_staging_desktop_has_no_capability_and_answers_404(self):
        self.cfg.update(enrollUrl="https://os.ezil.work/api/compute/aws/enroll")
        desktop.browser_env(self.cfg)                         # this boot's spec, off staging
        out = self.send()
        self.assertTrue(out.startswith(b"HTTP/1.1 404") and b"browser_unavailable" in out, out[:80])
        self.assertEqual(self.sidecar.requests, [])

    def test_unexpected_sidecar_answers_are_503(self):
        big = b"{" + b" " * edge.MAX_BROWSER_RESPONSE + b"}"
        for answer in (b"HTTP/1.1 500 Oops\r\nContent-Length: 2\r\n\r\n{}",
                       b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]",
                       b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nnot",
                       b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
                       b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(big)).encode() + b"\r\n\r\n" + big,
                       b"HTTP/1.1 200 OK\r\n\r\n{}"):
            with self.subTest(answer=answer[:30]):
                self.sidecar.answer = answer
                out = self.send()
                self.assertTrue(out.startswith(b"HTTP/1.1 503") and b"browser_unavailable" in out, out[:80])

    def test_a_capture_sized_answer_is_relayed_and_anything_over_96_kib_is_503(self):
        def answer(size):
            payload = {"ok": True, "observed": "public_page", "image": {"mime": "image/jpeg", "data": ""}}
            payload["image"]["data"] = "A" * (size - len(json.dumps(payload, separators=(",", ":"))))
            data = json.dumps(payload, separators=(",", ":")).encode()
            self.assertEqual(len(data), size)
            return payload, (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                             + str(size).encode() + b"\r\n\r\n" + data)
        self.assertEqual(edge.MAX_BROWSER_RESPONSE, 98304)
        for size in (16385, 90000, 98304):
            with self.subTest(size=size):
                payload, self.sidecar.answer = answer(size)
                out = self.send()
                self.assertTrue(out.startswith(b"HTTP/1.1 200"), out[:80])
                self.assertEqual(json.loads(out.split(b"\r\n\r\n", 1)[1]), payload)
        _, self.sidecar.answer = answer(98305)
        out = self.send()
        self.assertTrue(out.startswith(b"HTTP/1.1 503") and b"browser_unavailable" in out, out[:80])

    def test_sidecar_401_is_relayed_and_down_sidecar_is_503(self):
        self.sidecar.answer = (b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 45\r\n\r\n"
                               b'{"ok": false, "error": "browser_unavailable"}')
        self.assertTrue(self.send().startswith(b"HTTP/1.1 401"))
        self.sidecar.close()
        time.sleep(0.1)
        out = self.send()
        self.assertTrue(out.startswith(b"HTTP/1.1 503"), out[:80])


if __name__ == "__main__":
    unittest.main()
