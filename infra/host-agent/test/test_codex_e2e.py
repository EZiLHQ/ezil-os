#!/usr/bin/env python3
"""Offline end-to-end test of the managed Codex panel ("two-turn signed"), docs/MANAGED-CODEX-PANEL-CONTRACT.md.
No root, netns, runc or network beyond 127.0.0.1; one fake clock drives the edge, gate, forwarder and grant source.

  Worker-signed ci1 body (§6 intent and key) -> edge POST /__ezil/control/codex-intent/<sha256> (gw1) -> store
  -> codex_service tick (ci1 gate ON) -> per-boot socket -> the EZiL wrapper (pinned bytes but for the socket and
  node paths) -> the pinned relay -> panel_channel OPEN with exactly the measured argv (one ci1 launch consumed)
  -> launcher (stands in for the isolated runtime: it maps the runtime home to the host path, as the bind does)
  -> an app-server-like program reading the rendered CODEX_HOME -> the real codex_forwarder -> a stub Gateway,
  with ezg_ grants from codex_grant.AppRenewalSource against a stub app that verifies the §4 signature and the ci1
  MAC. Turn 1 is a tool loop (2 requests), turn 2 one request; the first grant expires between the turns, so a
  renewal happens and turn 2 carries the second grant.

With EZIL_CODEX_REAL_BINARY naming the pinned codex (sha256 d4ecbfd7...), the same flow also runs the REAL binary
as the app-server (catalog entry extracted from it at its pinned digest). Otherwise that case is skipped.

Negatives through the same edge and service: a pi1 body, a claude-* model, another boot, an expired intent, a
re-signed operation, more than 64 launches and a window over 1 h each leave Codex OFF (no socket); another argv is
ERROR refused with nothing consumed; a used-up intent turns the socket off.
Run: python3 -m unittest -v test_codex_e2e   (from infra/host-agent/test)."""
import copy
import hashlib
import hmac
import http.server
import json
import os
import queue
import shutil
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import (codex_grant, codex_guest, codex_home, codex_intent, codex_launch as cl,  # noqa: E402
                       codex_service as cs, config, edge, panel_channel as pc, panel_intent)
import test_codex_intent as tci  # noqa: E402

NODE = shutil.which("node")
REAL = os.environ.get("EZIL_CODEX_REAL_BINARY")
KEY = tci.KEY
LEASE = tci.LEASE
BOOT = tci.BOOT
CID = LEASE["computerId"]
T0 = tci.NOW
SOL = "gpt-6.1-sol"
FIRST_GRANT_MS = 90_000          # the stub app's first grant: 90 s, so 40 s later less than 60 s are left

STUB_APP_SERVER = r'''
import json, os, sys, tomllib, urllib.error, urllib.request
home = os.environ["CODEX_HOME"]
with open(os.path.join(home, "config.toml"), "rb") as f:
    cfg = tomllib.load(f)
assert cfg["analytics"]["enabled"] is False and cfg["model_provider"] == "ezil"
prov = cfg["model_providers"]["ezil"]
with open(cfg["model_catalog_json"].replace(os.environ["EZIL_RUNTIME_HOME"], home), "rb") as f:
    catalog = json.load(f)
url, key = prov["base_url"] + "/responses", os.environ[prov["env_key"]]


def post(body, turn_id):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"content-type": "application/json", "authorization": "Bearer " + key,
                                          "x-codex-turn-metadata": json.dumps({"turn_id": turn_id})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


turns = 0
for line in sys.stdin:
    m = json.loads(line)
    method = m.get("method")
    if method == "initialize":
        send({"id": m["id"], "result": {"userAgent": "stub-app-server", "models": [e["slug"] for e in catalog["models"]]}})
    elif method == "thread/start":
        send({"id": m["id"], "result": {"thread": {"id": "thread-stub"}}})
    elif method == "turn/start":
        turns += 1
        turn_id = f"turn-{turns}"
        send({"id": m["id"], "result": {"turn": {"id": turn_id}}})
        items = [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": m["params"]["input"][0]["text"]}]}]
        statuses = []
        while True:
            status, raw = post({"model": cfg["model"], "input": items, "stream": True,
                                "client_metadata": {"turn_id": turn_id}}, turn_id)
            statuses.append(status)
            if status != 200:
                break
            out = [json.loads(l[6:])["item"] for l in raw.decode().splitlines()
                   if l.startswith("data: ") and json.loads(l[6:]).get("type") == "response.output_item.done"]
            items += out
            calls = [i for i in out if i["type"] == "function_call"]
            if not calls:
                break
            items += [{"type": "function_call_output", "call_id": c["call_id"], "output": "ok"} for c in calls]
        send({"method": "turn/completed", "params": {"turn": {"id": turn_id, "status": "completed" if statuses[-1] == 200
                                                               else "failed"}, "requests": statuses}})
'''


def sse(events):
    return b"".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode() for e in events)


class _TS(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


class StubApp:
    """The app's POST /api/compute/aws/codex-grant, verifying exactly what contract §4 says, in order."""

    def __init__(self, clock_ms):
        self.clock_ms, self.calls, self.issued = clock_ms, [], []
        app = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                status, doc = app.answer(self.path, {k.lower(): v for k, v in self.headers.items()}, body)
                data = json.dumps(doc).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        self.server = _TS(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}{codex_grant.APP_GRANT_PATH}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def answer(self, path, h, body):
        rec = {"path": path, "body": body, "headers": h}
        self.calls.append(rec)
        ts, cid, gen, epoch = h.get("x-ezil-timestamp"), h.get("x-ezil-computer-id"), h.get("x-ezil-generation"), \
            h.get("x-ezil-lease-epoch")
        msg = f"ezil-codex-grant-v1|{ts}|{cid}|{gen}|{epoch}|{hashlib.sha256(body).hexdigest()}"
        want = "v1=" + hmac.new(KEY, msg.encode(), hashlib.sha256).hexdigest()
        now = self.clock_ms()
        if path != codex_grant.APP_GRANT_PATH or not hmac.compare_digest(h.get("x-ezil-signature", ""), want) \
                or abs(now // 1000 - int(ts)) > 300:
            return 401, {"error": "bad_signature"}
        doc = json.loads(body)
        intent, mac = doc["intent"], doc["mac"]
        canonical = json.dumps(intent, sort_keys=True, separators=(",", ":")).encode()
        if not hmac.compare_digest(hmac.new(KEY, b"ci1|" + canonical, hashlib.sha256).hexdigest(), mac):
            return 403, {"error": "codex_intent_invalid"}
        if (intent["computerId"], str(intent["generation"]), str(intent["leaseEpoch"])) != (cid, gen, epoch):
            return 403, {"error": "codex_intent_invalid"}
        if not intent["notBefore"] <= now < intent["notAfter"]:
            return 403, {"error": "codex_intent_invalid"}
        grant = "ezg_" + hashlib.sha256(f"grant-{len(self.issued)}".encode()).hexdigest()[:43]
        self.issued.append(grant)
        rec["ok"] = True
        return 200, {"grant": grant, "expiresAt": min(now + FIRST_GRANT_MS if len(self.issued) == 1 else now + 300_000,
                                                      intent["notAfter"])}

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class StubGateway:
    """POST /v1/responses: requires the latest grant the stub app issued; a tool call first, then messages."""

    def __init__(self, app):
        self.app, self.calls = app, []
        gw = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                headers = {k.lower(): v for k, v in self.headers.items()}
                i = len(gw.calls)
                gw.calls.append({"path": self.path, "headers": headers, "body": body})
                if not gw.app.issued or headers.get("authorization") != f"Bearer {gw.app.issued[-1]}":
                    data, status, ctype = b'{"error":{"code":"unauthorized"}}', 401, "application/json"
                else:
                    item = ({"type": "function_call", "id": f"fc_{i}", "status": "completed", "name": "sleep",
                             "namespace": "clock", "arguments": "{\"duration_ms\": 1}", "call_id": f"call_{i}"}
                            if i == 0 else
                            {"type": "message", "id": f"msg_{i}", "status": "completed", "role": "assistant",
                             "content": [{"type": "output_text", "text": f"E2E-OK-{i}", "annotations": []}]})
                    items = [{"type": "reasoning", "id": f"rs_{i}", "summary": [], "encrypted_content": f"opaque-{i}"},
                             item]
                    ev = [{"type": "response.created", "response": {"id": f"r{i}"}}]
                    ev += [{"type": "response.output_item.done", "output_index": k, "item": it}
                           for k, it in enumerate(items)]
                    ev.append({"type": "response.completed", "response": {"id": f"r{i}", "usage": {
                        "input_tokens": 1, "input_tokens_details": {"cached_tokens": 0}, "output_tokens": 1,
                        "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 2}}})
                    data, status, ctype = sse(ev), 200, "text/event-stream"
                self.send_response(status)
                self.send_header("content-type", ctype)
                self.send_header("x-ezil-request-id", f"gw-{i}")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        self.server = _TS(("127.0.0.1", 0), H)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def synthetic_entry():
    return {"slug": SOL, "display_name": "gpt-6.1-sol (synthetic)", "context_window": 272000}


class Rig(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-codex-e2e-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        for sub in ("run", "state", "workspace"):
            os.mkdir(os.path.join(self.tmp, sub), 0o700)
        self.cfg = config.Config(stateDir=os.path.join(self.tmp, "state"), runDir=os.path.join(self.tmp, "run"))
        self.workspace = os.path.join(self.tmp, "workspace")
        self.now_ms = T0
        self.logs, self.records, self.launches, self.children = [], [], [], []
        self.edge = edge.Edge(self.cfg, LEASE, KEY, sequencer=mock.Mock(), clock=lambda: self.now_ms / 1000,
                              log=self.logs.append, boot_id=lambda: BOOT)
        self.app = StubApp(lambda: self.now_ms)
        self.addCleanup(self.app.close)
        self.gw = StubGateway(self.app)
        self.addCleanup(self.gw.close)
        self.home = cl.home_dir(self.cfg, CID, LEASE["generation"])
        self.program = None
        self.catalog = lambda models: [synthetic_entry()]
        # Where Codex sees its home. The runtime binds the host home at cl.RUNTIME_HOME; without a mount namespace
        # the real binary (which opens model_catalog_json by that path) runs with the host path itself.
        self.runtime_home = cl.RUNTIME_HOME

    def make_service(self):
        binding = {**LEASE, "bootId": BOOT}
        gate = codex_intent.gate(codex_intent.stored_source(self.cfg.runDir), lambda: KEY, binding, lambda: self.now_ms,
                                 codex_intent.state_dir(self.cfg))
        grants = codex_grant.AppRenewalSource(self.app.url, KEY, (CID, LEASE["generation"], LEASE["leaseEpoch"]),
                                              lambda: codex_intent.load_body(self.cfg.runDir), clock=lambda: self.now_ms,
                                              wall=lambda: self.now_ms // 1000, log=self.logs.append)
        self.sock_path = cs.socket_path(self.cfg, LEASE, BOOT)
        os.makedirs(os.path.dirname(self.sock_path), mode=0o711)
        svc = cs.CodexPanelService(binding, cs.settings({"forwarderPort": free_port()}), gate=gate,
                                   grant_provider=grants, upstream=self.gw.origin, home=self.home,
                                   runtime_home=self.runtime_home, netns_path="/unused-netns", namespaces=lambda: pc.namespaces_of(os.getpid()),
                                   catalog_source=lambda models: self.catalog(models), clock_ms=lambda: self.now_ms,
                                   log=self.logs.append, meter=self.records.append, listen=self.listen,
                                   socket_path=self.sock_path, launcher=self.launcher, guest_ready=lambda: True,
                                   live_boot_id=lambda: BOOT)
        self.addCleanup(svc.stop)
        return svc

    def listen(self, netns_path, port):
        # Stands in for panel_runtime.listen_in_netns: 127.0.0.1:<forwarderPort> (here in the test's own netns).
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", port))
        s.listen(16)
        return s

    def launcher(self, argv, env, session, cwd):
        """Stands in for panel_runtime's runc launch: checks the host-built argv/env, then runs the program with the
        runtime's binds translated to host paths (the runtime home -> the managed home on the host)."""
        self.assertEqual(argv, [cl.RUNTIME_CLI, *cl.ARGV])
        self.assertEqual(set(env), set(cl.ENV_KEYS))
        self.assertEqual((env["CODEX_HOME"], env["HOME"], env["RUST_LOG"], env["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"]),
                         (self.runtime_home, cl.RUNTIME_HOME, "warn", "codex_vscode"))
        self.assertTrue(env["PATH"].startswith(cl.RUNTIME_BIN + ":"))
        self.launches.append((argv, env, cwd))
        run_env = {**env, "CODEX_HOME": self.home, "HOME": self.home, "EZIL_RUNTIME_HOME": cl.RUNTIME_HOME}
        if self.program == "real":
            run_env["PATH"] = os.path.dirname(REAL) + ":/usr/bin:/bin"
            cmd = [REAL, *cl.ARGV]
        else:
            run_env["PATH"] = "/usr/bin:/bin"
            stub = os.path.join(self.tmp, "stub_app_server.py")
            with open(stub, "w") as f:
                f.write(STUB_APP_SERVER)
            cmd = [sys.executable, "-I", stub]
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=run_env,
                             cwd=self.workspace)
        self.children.append(p)
        self.addCleanup(lambda: p.poll() is None and (p.kill(), p.wait()))
        for f in (p.stdin, p.stdout, p.stderr):
            self.addCleanup(f.close)
        return p

    def deliver(self, i=None, mac=None, key=KEY):
        data = tci.body(i, mac=mac, key=key)
        path = "/__ezil/control/codex-intent/" + hashlib.sha256(data).hexdigest()
        lines = [f"POST {path} HTTP/1.1", "Host: origin.example",
                 f"x-ezil-gw: {tci.gw('POST', path, ts=self.now_ms // 1000)}", f"Content-Length: {len(data)}"]
        client = tci.Client(("\r\n".join(lines) + "\r\n\r\n").encode() + data)
        self.edge.handle(client)
        head, _, payload = client.out.partition(b"\r\n\r\n")
        return int(head.split(b" ", 2)[1]), json.loads(payload), data

    def wrapper(self):
        """The pinned wrapper with only the socket and node paths substituted, beside the pinned relay."""
        d = os.path.join(self.tmp, "guest-bin")
        os.makedirs(d, exist_ok=True)
        text = codex_guest.WRAPPER.replace(codex_guest.GUEST_SOCKET.encode(), self.sock_path.encode()) \
                                  .replace(codex_guest.GUEST_NODE.encode(), NODE.encode())
        for name, data, mode in (("codex", text, 0o755), (codex_guest.RELAY_NAME, codex_guest.RELAY, 0o644)):
            with open(os.path.join(d, name), "wb") as f:
                f.write(data)
            os.chmod(os.path.join(d, name), mode)
        return os.path.join(d, "codex")

    def used(self):
        try:
            with open(os.path.join(codex_intent.state_dir(self.cfg), "codex-launches.json")) as f:
                return {k: v["used"] for k, v in json.load(f).items()}
        except FileNotFoundError:
            return {}


class Guest:
    """The extension's side: the wrapper process, JSON-RPC lines over its stdio."""

    def __init__(self, test, wrapper):
        env = {"PATH": "/usr/bin:/bin", "HOME": "/root", "EZIL_AI_PROXY_TOKEN": "guest-secret-token",
               "OPENAI_API_KEY": "sk-guest-never-sent"}
        self.p = subprocess.Popen([wrapper, *cl.ARGV], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=env, cwd=test.workspace)
        test.addCleanup(self._cleanup)
        self.inbox, self.next_id, self.methods, self.server_requests = queue.Queue(), 100, [], []
        self.warnings = []
        self.stderr = []
        threading.Thread(target=lambda: [self.inbox.put(json.loads(line)) for line in self.p.stdout if line.strip()],
                         daemon=True).start()
        threading.Thread(target=lambda: [self.stderr.append(line) for line in self.p.stderr], daemon=True).start()

    def _cleanup(self):
        if self.p.poll() is None:
            self.p.kill()
        self.p.wait()
        for f in (self.p.stdin, self.p.stdout, self.p.stderr):
            try:
                f.close()
            except (OSError, ValueError):
                pass

    def send(self, obj):
        self.p.stdin.write((json.dumps(obj) + "\n").encode())
        self.p.stdin.flush()

    def pump(self, done, timeout=120):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                m = self.inbox.get(timeout=0.5)
            except queue.Empty:
                if self.p.poll() is not None:
                    return {"error": "exited", "stderr": b"".join(self.stderr).decode(errors="replace")}
                continue
            if "method" in m and "id" in m:          # a server request: declined, as a minimal client would
                self.server_requests.append(m["method"])
                self.send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "declined"}})
                continue
            if "method" in m:
                self.methods.append(m["method"])
                if m["method"] in ("configWarning", "warning"):
                    self.warnings.append(m.get("params"))
            if done(m):
                return m
        return {"error": "timeout"}

    def call(self, method, params, timeout=120):
        self.next_id += 1
        rid = self.next_id
        self.send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        return self.pump(lambda m: m.get("id") == rid and ("result" in m or "error" in m), timeout)

    def turn(self, thread_id, text):
        r = self.call("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": text}]})
        done = self.pump(lambda m: m.get("method") == "turn/completed", 180)
        return r, done

    def close(self):
        self.p.stdin.close()
        return self.p.wait(30)


@unittest.skipUnless(NODE, "node runs the guest relay")
class TwoTurnSigned(Rig):
    def run_two_turns(self):
        svc = self.make_service()
        self.assertFalse(svc.tick(), "OFF before any intent")
        self.assertFalse(os.path.exists(self.sock_path))
        status, reply, delivered = self.deliver()
        self.assertEqual((status, reply["state"]), (200, "stored"))
        self.assertTrue(svc.tick(), "ON for the delivered ci1 intent")
        self.assertTrue(stat.S_ISSOCK(os.lstat(self.sock_path).st_mode))
        guest = Guest(self, self.wrapper())
        init = guest.call("initialize", {"clientInfo": {"name": "codex_vscode", "title": "Codex",
                                                        "version": "26.51123.101703"}})
        self.assertIn("result", init, init)
        guest.send({"jsonrpc": "2.0", "method": "initialized"})
        started = guest.call("thread/start", {"cwd": self.workspace})
        thread_id = ((started.get("result") or {}).get("thread") or {}).get("id")
        self.assertTrue(thread_id, started)

        r1, done1 = guest.turn(thread_id, "Call clock.sleep once with 1 ms, then reply.")
        self.assertIn("result", r1, r1)
        self.assertEqual(done1.get("method"), "turn/completed", done1)
        self.assertEqual(((done1.get("params") or {}).get("turn") or {}).get("status"), "completed", done1)
        turn1_requests = len(self.gw.calls)
        self.assertEqual(turn1_requests, 2, "turn 1 is a tool loop: 2 Responses requests")
        self.assertEqual(len(self.app.issued), 1)

        # The first grant (90 s) now has less than 60 s left: the next request renews it from the app.
        self.now_ms += 40_000
        r2, done2 = guest.turn(thread_id, "Reply once more.")
        self.assertEqual(((done2.get("params") or {}).get("turn") or {}).get("status"), "completed", done2)
        self.assertEqual(len(self.gw.calls), 3, "turn 2 is one request")
        self.assertEqual(guest.close(), 0, b"".join(guest.stderr))
        return delivered, guest

    def check(self, delivered, guest):
        # One launch, one ci1 launch consumed, exactly the measured argv and env (checked in launcher()).
        self.assertEqual(len(self.launches), 1)
        self.assertEqual(self.used(), {tci.INTENT["operationId"]: 1})
        # Grants: two from the app, each request signed per §4 over the delivered body, verbatim.
        self.assertEqual(len(self.app.issued), 2)
        self.assertTrue(all(c.get("ok") for c in self.app.calls), self.app.calls)
        self.assertTrue(all(c["body"] == delivered for c in self.app.calls))
        auths = [c["headers"]["authorization"] for c in self.gw.calls]
        self.assertEqual(auths, [f"Bearer {self.app.issued[0]}"] * 2 + [f"Bearer {self.app.issued[1]}"])
        for c in self.gw.calls:
            self.assertEqual(c["path"], "/v1/responses")
            self.assertEqual(json.loads(c["body"])["model"], SOL)
            self.assertNotIn("ezil-codex-placeholder", json.dumps(c["headers"]))
            self.assertFalse({"x-codex-turn-metadata", "session-id", "originator", "x-client-request-id"}
                             & set(c["headers"]), "no client header is copied")
        keys = [c["headers"]["idempotency-key"] for c in self.gw.calls]
        self.assertEqual(len(set(keys)), 3)
        self.assertEqual([(r["status"], r["outcome"]) for r in self.records], [(200, "ok")] * 3)
        # Nothing secret in the host's logs or records; the guest's own secrets never left it.
        text = "\n".join(self.logs) + json.dumps(self.records)
        for secret in (*self.app.issued, tci.CI1_MAC, KEY.hex()):
            self.assertNotIn(secret, text)
        for c in self.gw.calls + self.app.calls:
            blob = json.dumps(c["headers"]) + c["body"].decode(errors="replace")
            self.assertNotIn("guest-secret-token", blob)
            self.assertNotIn("sk-guest-never-sent", blob)

    def test_two_turns_with_a_grant_renewal_between_them(self):
        self.check(*self.run_two_turns())
        with open(os.path.join(self.home, codex_home.CATALOG)) as f:
            self.assertEqual(json.load(f), {"models": [synthetic_entry()]})

    @unittest.skipUnless(REAL and os.path.isfile(REAL or ""), "set EZIL_CODEX_REAL_BINARY to the pinned codex binary")
    def test_the_real_pinned_binary_as_the_app_server(self):
        self.program = "real"
        self.runtime_home = self.home
        cache = codex_home.CatalogCache()
        self.catalog = lambda models: cache.catalog(REAL, models)
        delivered, guest = self.run_two_turns()
        self.check(delivered, guest)
        self.assertEqual(guest.server_requests, [], "no server request (contract §1)")
        bodies = [len(c["body"]) for c in self.gw.calls]
        print(f"\nreal codex app-server: request bytes {bodies}, methods {sorted(set(guest.methods))}, "
              f"warnings {json.dumps(guest.warnings)[:1500]}", file=sys.stderr)


@unittest.skipUnless(NODE, "node runs the guest relay")
class Negatives(Rig):
    def setUp(self):
        super().setUp()
        self.svc = self.make_service()

    def assert_off(self):
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.exists(self.sock_path), "no socket: the wrapper runs the user's own codex")

    def test_refused_deliveries_leave_codex_off(self):
        nb = tci.INTENT["notBefore"]
        pi1 = tci.intent(models={"foreground": "claude-opus-5-5", "small": "claude-haiku-5-5"})
        cases = (
            ("pi1 MAC", None, tci.PI1_MAC, "codex_intent_bad_mac"),
            ("pi1 intent", pi1, panel_intent.sign(KEY, pi1), "codex_intent_bad_mac"),
            ("claude model", tci.intent(models=["claude-opus-5-5"]), None, "codex_intent_malformed"),
            ("other boot", tci.intent(bootId="0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5e"), None, "codex_intent_other_computer"),
            ("other epoch", tci.intent(leaseEpoch=8), None, "codex_intent_other_computer"),
            ("other generation", tci.intent(generation=4), None, "codex_intent_other_computer"),
            ("other computer", tci.intent(computerId="6c81fb63-0000-4000-8000-0000000000dd"), None,
             "codex_intent_other_computer"),
            ("expired", tci.intent(notBefore=T0 - 3_600_000, notAfter=T0), None, "codex_intent_expired"),
            ("outside window", tci.intent(notBefore=T0 + 60_000, notAfter=T0 + 120_000), None,
             "codex_intent_not_yet_valid"),
            ("65 launches", tci.intent(maxLaunches=65), None, "codex_intent_malformed"),
            ("window over 1 h", tci.intent(notAfter=nb + 3_600_001), None, "codex_intent_malformed"),
            ("other key", None, None, "codex_intent_bad_mac"),
        )
        for name, i, mac, code in cases:
            with self.subTest(name):
                status, reply, _ = self.deliver(i, mac=mac, key=b"z" * 32 if name == "other key" else KEY)
                self.assertEqual((status, reply), (409, {"ok": False, "error": code}))
                self.assert_off()
        self.assertEqual(self.app.calls + self.gw.calls, [])

    def test_a_re_signed_operation_is_refused_and_the_stored_one_stays(self):
        self.assertEqual(self.deliver()[0], 200)
        self.assertEqual(self.deliver(tci.intent(maxLaunches=64))[1]["error"], "codex_intent_replayed")
        self.assertEqual(codex_intent.load(self.cfg.runDir)[0]["maxLaunches"], 8)

    def test_another_argv_is_refused_and_nothing_is_consumed(self):
        self.deliver()
        self.assertTrue(self.svc.tick())
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(15)
        s.connect(self.sock_path)
        import test_panel_channel as tpc
        tpc.send(s, pc.OPEN, tpc.open_frame(["app-server", "--listen", "ws://0.0.0.0:1"], cwd="/workspace"))
        fs = tpc.frames(s)
        s.close()
        self.assertEqual(tpc.error_of(fs), "refused")
        self.assertEqual((self.launches, self.used()), ([], {}))

    def test_expiry_and_a_used_up_intent_turn_the_socket_off(self):
        self.deliver(tci.intent(maxLaunches=1))
        self.assertTrue(self.svc.tick())
        guest = Guest(self, self.wrapper())
        self.assertIn("result", guest.call("initialize", {"clientInfo": {"name": "codex_vscode"}}))
        self.assertTrue(self.svc.tick() is False, "the one launch is used: no new launch")
        self.assertFalse(os.path.exists(self.sock_path))
        self.assertEqual(guest.close(), 0)
        self.now_ms = tci.INTENT["notAfter"]
        self.assert_off()


if __name__ == "__main__":
    unittest.main()
