#!/usr/bin/env python3
"""Unprivileged tests for the managed panel's host composition (panel_service.py), with the real
intent store, IntentGate, PanelServer and Forwarder, real MAC'd intents, a mock OS AI proxy on
127.0.0.1 and an injected launcher (a real child process). No root, runc or network:
  * OFF (no socket in the guest's directory) without a verified intent, without the relay
    config's OS proxy route, or without a running desktop; and when the intent expires;
  * ON only for a verified intent: the socket serves host-built launches, and the forwarder
    sends the intent's models to <origin>/ai/v1/messages with the proxy token;
  * a newer operation restarts both, and until then the old forwarder refuses (403);
  * an intent signed with another key never turns it ON;
  * the proxy token is never in a meter record, the log or stderr;
  * settings, the OS proxy route and the desktop's namespaces are read fail-closed.
Run: python3 -m unittest -v test_panel_service   (from infra/host-agent/test)."""
import http.client
import http.server
import io
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import config, desktop, panel_channel as pc, panel_intent, panel_intent_store  # noqa: E402
from ezil_host import panel_launch, panel_runtime, panel_service, vendor_cli  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

KEY = b"\x11" * 32
OTHER_KEY = b"\x22" * 32
A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
OWNER = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
BOOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9"
OP1 = "11111111-2222-4333-8444-555555555555"
OP2 = "66666666-7777-4888-9999-aaaaaaaaaaaa"
LEASE = {"generation": 3, "leaseEpoch": 4, "computerId": A}
BINDING = {"computerId": A, "generation": 3, "leaseEpoch": 4, "bootId": BOOT}
FG, SMALL = "claude-sonnet-5-5", "claude-haiku-5-5"
PROXY_TOKEN = "9a" * 32
NEW_TOKEN = "4c" * 32
AUTH = ["auth", "status", "--json"]
SESSION_ARGV = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
                "--permission-prompt-tool=stdio", "--setting-sources=user", "--permission-mode=default"]
# A probe prints and exits; a session prints and then waits on stdin, like the CLI's stream-json session.
PROBE_CHILD = "import sys; sys.stdout.write('launched'); sys.exit(4)"
SESSION_CHILD = "import sys; sys.stdout.write('session'); sys.stdout.flush(); sys.stdin.read()"


def wait_for(cond, timeout=10):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Proxy:
    """Mock EZiL OS AI proxy: records each request; answers SSE with the request's nonce."""

    def __init__(self):
        self.calls = []
        # Cleared: a request is held after its body is read (an admitted stream still in flight).
        self.hold, self.arrived = threading.Event(), threading.Event()
        self.hold.set()
        proxy = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_POST(self):
                data = self.rfile.read(int(self.headers.get("content-length", "0")))
                proxy.calls.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": data})
                proxy.arrived.set()
                proxy.hold.wait(10)
                nonce = json.loads(data)["messages"][0]["content"].encode()
                payload = b"event: content_block_delta\ndata: {\"text\":\"" + nonce + b"\"}\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("x-ezil-request-id", "os-req-1")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.server.daemon_threads = True
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def plain_listen(_path, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", port))
    s.listen(8)
    return s


class Base(unittest.TestCase):
    def setUp(self):
        self.stderr = io.StringIO()
        p = mock.patch.object(sys, "stderr", self.stderr)
        p.start()
        self.addCleanup(p.stop)
        self.d = tempfile.mkdtemp(prefix="ezil-panel-service-")
        self.addCleanup(shutil.rmtree, self.d, True)
        for sub in ("state", "run"):
            os.makedirs(os.path.join(self.d, sub), mode=0o700)
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(stateDir=os.path.join(self.d, "state"), runDir=os.path.join(self.d, "run"))
        self.now = int(time.time() * 1000)
        self.proxy = Proxy()
        self.addCleanup(self.proxy.close)
        self.route_on, self.desktop_on, self.cli_on, self.token = True, True, True, PROXY_TOKEN
        self.records, self.logs, self.launches, self.children = [], [], [], []
        self.conf = dict(panel_service.DEFAULTS, forwarderPort=free_port())
        self.svc = panel_service.PanelService(
            self.cfg, LEASE, self.conf, key=KEY, boot_id=BOOT, launcher=self.launcher, netns_path="/unused",
            namespaces=lambda: pc.namespaces_of(os.getpid()) if self.desktop_on else None,
            clock_ms=lambda: self.now, route=self.route, log=self.logs.append, meter=self.records.append,
            forwarder_timeouts=(2.0, 5.0), listen=plain_listen, live_boot_id=lambda: BOOT, cli_ready=lambda: self.cli_on)
        self.addCleanup(self.cleanup)

    def cleanup(self):
        self.svc.stop()
        for p in self.children:
            if p.poll() is None:
                p.kill()
                p.wait()
        dumped = json.dumps(self.records) + json.dumps(self.logs) + self.stderr.getvalue()
        self.assertNotIn(PROXY_TOKEN, dumped)
        self.assertNotIn(NEW_TOKEN, dumped)

    def route(self):
        return (self.proxy.origin, self.token, self.now + 600_000) if self.route_on else None

    def launcher(self, argv, env, session, cwd):
        self.launches.append((argv, env, session, cwd))
        child = PROBE_CHILD if panel_launch.is_probe(argv[1:]) else SESSION_CHILD
        p = subprocess.Popen([sys.executable, "-c", child],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"})
        self.children.append(p)
        return p

    def open_session(self):
        """A running panel session: OPEN with the session argv, the connection left open."""
        before = len(self.children)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(10)
        s.connect(self.socket_path())
        self.addCleanup(s.close)
        payload = json.dumps({"argv": SESSION_ARGV, "cwd": "/workspace"}).encode()
        s.sendall(struct.pack(">BI", pc.OPEN, len(payload)) + payload)
        self.assertTrue(wait_for(lambda: len(self.children) == before + 1))
        self.assertEqual(s.recv(5, socket.MSG_PEEK)[:1], bytes([pc.STDOUT]))      # it runs (not ERROR)
        return s, self.children[-1]

    def intent(self, op=OP1, **kw):
        it = {"v": 1, "operationId": op, "ownerUserId": OWNER, **BINDING, "models": {"foreground": FG, "small": SMALL},
              "maxLaunches": 8, "notBefore": self.now - 1000, "notAfter": self.now + 600_000}
        it.update(kw)
        return it

    def deliver(self, it, key=KEY):
        body = json.dumps({"v": 1, "intent": it, "mac": panel_intent.sign(key, it)}).encode()
        return panel_intent_store.deliver(self.cfg.runDir, key, BINDING, body, self.now)

    def socket_path(self):
        return os.path.join(pc.socket_dir_for(self.cfg.runDir, A, 3, BOOT), pc.SOCKET_NAME)

    def probe(self, argv=AUTH):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(10)
        s.connect(self.socket_path())
        payload = json.dumps({"argv": argv, "cwd": "/workspace/app"}).encode()
        s.sendall(struct.pack(">BI", pc.OPEN, len(payload)) + payload + struct.pack(">BI", pc.STDIN_EOF, 0))
        out = b""
        while chunk := s.recv(65536):
            out += chunk
        s.close()
        frames, at = [], 0
        while at < len(out):
            t, n = struct.unpack(">BI", out[at:at + 5])
            frames.append((t, out[at + 5:at + 5 + n]))
            at += 5 + n
        return frames

    def message(self, model=FG, nonce="nonce-1", max_tokens=64):
        c = http.client.HTTPConnection("127.0.0.1", self.conf["forwarderPort"], timeout=10)
        doc = json.dumps({"model": model, "max_tokens": max_tokens, "stream": True,
                          "messages": [{"role": "user", "content": nonce}]}).encode()
        c.request("POST", "/v1/messages?beta=true", body=doc,
                  headers={"content-type": "application/json", "anthropic-version": "2023-06-01",
                           "authorization": f"Bearer {panel_launch.PLACEHOLDER_TOKEN}"})
        r = c.getresponse()
        out = r.read()
        c.close()
        return r.status, out


class OnOff(Base):
    def test_off_without_a_delivered_intent(self):
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.exists(self.socket_path()))
        self.assertEqual(self.proxy.calls, [])

    def test_on_for_a_verified_intent_serves_launches_and_forwards_to_the_os_proxy(self):
        self.deliver(self.intent())
        self.assertTrue(self.svc.tick())
        self.assertEqual(os.stat(self.socket_path()).st_mode & 0o777, 0o666)
        frames = self.probe()
        self.assertIn((pc.STDOUT, b"launched"), frames)
        self.assertEqual(frames[-1], (pc.EXIT, struct.pack(">i", 4)))
        [(argv, env, session, cwd)] = self.launches
        self.assertEqual(argv, [panel_runtime.RUNTIME_CLI, *AUTH])
        self.assertEqual(env["ANTHROPIC_BASE_URL"], f"http://127.0.0.1:{self.conf['forwarderPort']}")
        self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], panel_launch.PLACEHOLDER_TOKEN)
        self.assertEqual((env["ANTHROPIC_MODEL"], env["ANTHROPIC_SMALL_FAST_MODEL"]), (FG, SMALL))
        self.assertEqual((session.computerId, session.generation, session.bootId), (A, 3, BOOT))
        self.assertEqual(cwd, "/workspace/app")
        status, out = self.message(nonce="nonce-7f3a")
        self.assertEqual(status, 200)
        self.assertIn(b"nonce-7f3a", out)
        [call] = self.proxy.calls
        self.assertEqual(call["path"], "/ai/v1/messages")
        self.assertEqual(call["headers"]["authorization"], f"Bearer {PROXY_TOKEN}")
        self.assertNotIn(panel_launch.PLACEHOLDER_TOKEN, json.dumps(call["headers"]))
        deadline = time.monotonic() + 5     # the forwarder meters just after the client's last byte
        while not any(r["outcome"] == "ok" for r in self.records) and time.monotonic() < deadline:
            time.sleep(0.01)
        rec = next(r for r in self.records if r["outcome"] == "ok")
        self.assertEqual((rec["operationId"], rec["model"], rec["upstreamRequestId"]), (OP1, FG, "os-req-1"))

    def test_one_output_ceiling_the_cli_is_told_and_the_forwarder_enforces(self):
        # The lower of the staging pair's Gateway caps (Haiku 5.5 32000): the stock 128000 would be refused upstream.
        self.assertEqual(panel_service.DEFAULTS["maxTokens"], 32000)
        self.deliver(self.intent())
        self.svc.tick()
        self.probe()
        [(_argv, env, session, _cwd)] = self.launches
        self.assertEqual((env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], session.maxOutputTokens), ("32000", 32000))
        self.assertEqual(self.message(max_tokens=32000)[0], 200)
        self.assertEqual(self.message(max_tokens=32001)[0], 400)          # refused, never rewritten
        self.assertEqual(self.message(max_tokens=128000)[0], 400)
        self.assertEqual(len(self.proxy.calls), 1)

    def test_other_models_never_reach_the_proxy(self):
        self.deliver(self.intent())
        self.svc.tick()
        self.assertEqual(self.message(model="claude-opus-5-5")[0], 400)     # inline, never 401/403
        self.assertEqual(self.proxy.calls, [])

    def test_off_until_a_route_was_seen_with_a_running_desktop_and_a_verified_cli(self):
        self.deliver(self.intent())
        self.route_on = False
        self.assertFalse(self.svc.tick())
        self.route_on, self.desktop_on = True, False
        self.assertFalse(self.svc.tick())
        self.desktop_on, self.cli_on = True, False
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.exists(self.socket_path()))
        self.cli_on = True
        self.assertTrue(self.svc.tick())
        self.desktop_on = False
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.exists(self.socket_path()))
        with self.assertRaises(OSError):
            self.message()

    def test_an_expired_relay_config_never_ends_a_running_panel(self):
        # The relay config is re-pushed only by an open (<= 30 min ahead); the proxy token is per boot.
        self.deliver(self.intent(notAfter=self.now + 3_000_000))
        self.assertTrue(self.svc.tick())
        self.route_on = False
        self.now += 31 * 60_000
        self.assertTrue(self.svc.tick())
        self.assertTrue(os.path.exists(self.socket_path()))
        self.assertEqual(self.message()[0], 200)
        self.assertEqual(self.proxy.calls[-1]["headers"]["authorization"], f"Bearer {PROXY_TOKEN}")

    def test_a_fresh_route_replaces_the_token_seen_earlier(self):
        self.deliver(self.intent())
        self.svc.tick()
        self.token = NEW_TOKEN
        self.assertEqual(self.message()[0], 200)
        self.assertEqual(self.proxy.calls[-1]["headers"]["authorization"], f"Bearer {NEW_TOKEN}")

    def test_expiry_turns_it_off_and_the_socket_leaves_the_guest(self):
        self.deliver(self.intent(notAfter=self.now + 60_000))
        self.assertTrue(self.svc.tick())
        self.now += 60_000
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.exists(self.socket_path()))
        self.assertEqual(self.logs[-1], "off (drained)")      # no session was running
        self.assertIsNone(self.svc.active)

    def test_a_newer_operation_renews_in_place_and_the_old_binding_refuses_inline_meanwhile(self):
        self.deliver(self.intent())
        self.svc.tick()
        first, forwarder = self.svc.active["server"], self.svc.active["forwarder"]
        self.now += 1000
        self.deliver(self.intent(op=OP2))
        self.assertEqual(self.message()[0], 400)      # bound to OP1 until the next tick; inline, never 403
        self.assertEqual(self.proxy.calls, [])
        self.assertTrue(self.svc.tick())
        self.assertIs(self.svc.active["server"], first)
        self.assertIs(self.svc.active["forwarder"], forwarder)
        self.assertEqual(first.operation_id, OP2)
        self.assertEqual(self.message()[0], 200)

    def test_other_models_restart_both(self):
        self.deliver(self.intent())
        self.svc.tick()
        first = self.svc.active["server"]
        self.now += 1000
        self.deliver(self.intent(op=OP2, models={"foreground": FG, "small": "claude-haiku-5-6"}))
        self.assertTrue(self.svc.tick())
        self.assertIsNot(self.svc.active["server"], first)
        self.assertEqual(self.svc.active["server"].operation_id, OP2)
        self.assertIn("off (changed)", self.logs)
        self.assertEqual(self.message(model="claude-haiku-5-6")[0], 200)

    def test_an_intent_signed_with_another_key_never_turns_it_on(self):
        self.deliver(self.intent(), key=OTHER_KEY)
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.exists(self.socket_path()))


class BoundedConsent(Base):
    """QA finding 3: separate probe budget, no trap on a used-up intent, drain instead of kill,
    deliberate in-place renewal."""

    def ok_record(self, nonce_op):
        self.assertTrue(wait_for(lambda: any(r["outcome"] == "ok" and r["operationId"] == nonce_op for r in self.records)))

    def test_probes_never_spend_the_session_launch_and_a_used_up_intent_serves_no_socket(self):
        self.deliver(self.intent(maxLaunches=1))
        self.assertTrue(self.svc.tick())
        for argv in (AUTH, list(panel_launch.SETTINGS_PROBE), AUTH):
            self.assertEqual(self.probe(argv)[-1], (pc.EXIT, struct.pack(">i", 4)))
        self.assertTrue(self.svc.tick())                       # three probes later the session launch is intact
        s, child = self.open_session()
        self.assertFalse(self.svc.tick())                      # used up: no socket, no trap
        self.assertFalse(os.path.lexists(self.socket_path()))
        self.assertTrue(any(line.startswith("draining operation=") for line in self.logs))
        self.assertEqual(self.message(nonce="nonce-turn")[0], 200)   # the running session's turns go on
        self.assertIsNone(child.poll())
        s.close()                                              # the panel closes: its CLI ends
        self.assertTrue(wait_for(lambda: self.svc.active["server"].active == 0))
        self.assertFalse(self.svc.tick())
        self.assertIsNone(self.svc.active)
        self.assertEqual(self.logs[-1], "off (drained)")

    def test_a_used_up_intent_keeps_running_turns_for_its_whole_window(self):
        # Used up limits launches, not turns: no renewal-window clock runs while the intent authorizes.
        self.deliver(self.intent(maxLaunches=1, notAfter=self.now + 3_000_000))
        self.svc.tick()
        s, child = self.open_session()
        self.assertFalse(self.svc.tick())
        self.now += panel_service.RENEW_WINDOW_MS + panel_service.IN_FLIGHT_MAX_MS + 60_000
        self.assertFalse(self.svc.tick())
        self.assertIsNone(child.poll())
        self.assertEqual(self.message(nonce="nonce-late")[0], 200)
        self.assertIsNone(self.svc.active["endedAt"])

    def test_expiry_keeps_the_admitted_stream_refuses_new_turns_inline_and_ends_after_the_window(self):
        self.deliver(self.intent(notAfter=self.now + 60_000))
        self.assertTrue(self.svc.tick())
        s, child = self.open_session()
        self.proxy.hold.clear()
        got = {}
        t = threading.Thread(target=lambda: got.update(r=self.message(nonce="nonce-inflight")), daemon=True)
        t.start()
        self.assertTrue(self.proxy.arrived.wait(5))
        self.assertTrue(self.svc.active["forwarder"].in_flight())
        self.now += 60_000                                     # the intent ends mid-stream
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.lexists(self.socket_path()))
        self.assertEqual(self.svc.active["server"].active, 1)  # the session is not killed
        self.proxy.hold.set()
        t.join(10)
        self.assertEqual(got["r"][0], 200)
        self.assertIn(b"nonce-inflight", got["r"][1])          # the admitted response arrives whole
        status, out = self.message(nonce="nonce-after")
        self.assertEqual(status, 400)                          # no new turn, shown in the conversation
        self.assertIn("Open Claude Code with EZiL", json.loads(out)["error"]["message"])
        self.assertEqual(len(self.proxy.calls), 1)
        self.now += panel_service.RENEW_WINDOW_MS - 1
        self.assertFalse(self.svc.tick())
        self.assertIsNone(child.poll())                        # still waiting for a deliberate renewal
        self.now += 1
        self.assertFalse(self.svc.tick())
        self.assertIsNone(self.svc.active)
        self.assertTrue(wait_for(lambda: child.poll() is not None))
        self.assertEqual(self.logs[-1], "off (not renewed)")

    def test_a_stream_still_in_flight_at_the_window_end_gets_the_bounded_extra(self):
        self.deliver(self.intent(notAfter=self.now + 60_000))
        self.svc.tick()
        self.open_session()
        self.proxy.hold.clear()
        threading.Thread(target=lambda: self.message(nonce="slow"), daemon=True).start()
        self.assertTrue(self.proxy.arrived.wait(5))
        self.now += 60_000
        self.svc.tick()
        self.now += panel_service.RENEW_WINDOW_MS
        self.svc.tick()
        self.assertIsNotNone(self.svc.active)                  # in flight: not cut at the window end
        self.now += panel_service.IN_FLIGHT_MAX_MS
        self.svc.tick()
        self.assertIsNone(self.svc.active)                     # ...but bounded
        self.proxy.hold.set()

    def test_renewal_rebinds_in_place_the_session_continues_and_the_budget_is_fresh(self):
        self.deliver(self.intent(maxLaunches=1))
        self.svc.tick()
        server, forwarder = self.svc.active["server"], self.svc.active["forwarder"]
        s, child = self.open_session()
        self.assertFalse(self.svc.tick())                      # used up: draining
        self.now += 1000
        self.deliver(self.intent(op=OP2, maxLaunches=1))       # the owner chose Open Claude Code with EZiL again
        self.assertTrue(self.svc.tick())
        self.assertIs(self.svc.active["server"], server)
        self.assertIs(self.svc.active["forwarder"], forwarder)
        self.assertEqual(server.operation_id, OP2)
        self.assertTrue(os.path.exists(self.socket_path()))   # serving again
        self.assertIsNone(child.poll())                        # the running CLI was never restarted
        self.assertEqual(self.message(nonce="nonce-renewed")[0], 200)
        self.ok_record(OP2)
        self.assertEqual(self.probe()[-1], (pc.EXIT, struct.pack(">i", 4)))   # the new operation's budgets
        self.assertTrue(any(line.startswith(f"renewed operation={OP2}") for line in self.logs))

    def test_renewal_inside_the_window_after_expiry_resumes_the_same_session(self):
        self.deliver(self.intent(notAfter=self.now + 60_000))
        self.svc.tick()
        s, child = self.open_session()
        self.now += 60_000
        self.assertFalse(self.svc.tick())
        self.assertEqual(self.message()[0], 400)
        self.now += 120_000
        self.deliver(self.intent(op=OP2))
        self.assertTrue(self.svc.tick())
        self.assertIsNone(child.poll())
        self.assertEqual(self.message(nonce="nonce-back")[0], 200)
        self.ok_record(OP2)

    def test_nothing_renews_by_itself(self):
        self.deliver(self.intent(notAfter=self.now + 60_000))
        self.svc.tick()
        self.open_session()
        self.now += 60_000
        for _ in range(3):
            self.assertFalse(self.svc.tick())
            self.assertEqual(self.message()[0], 400)
        with self.assertRaises(Refused) as e:                  # the same operation cannot be re-signed longer
            self.deliver(self.intent())
        self.assertEqual(e.exception.code, "panel_intent_replayed")
        self.assertFalse(self.svc.tick())

    def test_a_stopped_desktop_ends_a_draining_panel_at_once(self):
        self.deliver(self.intent(maxLaunches=1))
        self.svc.tick()
        s, child = self.open_session()
        self.assertFalse(self.svc.tick())
        self.desktop_on = False
        self.assertFalse(self.svc.tick())
        self.assertIsNone(self.svc.active)
        self.assertTrue(wait_for(lambda: child.poll() is not None))
        self.assertEqual(self.logs[-1], "off (desktop_stopped)")


def leave_stale_socket(path):
    """What a SIGKILLed or OOM-killed panel step leaves: a bound socket nobody listens on."""
    os.makedirs(os.path.dirname(path), mode=0o711, exist_ok=True)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    s.close()


class UncleanStop(Base):
    def test_a_leftover_socket_traps_the_guest_until_an_off_tick_removes_it(self):
        leave_stale_socket(self.socket_path())
        c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        with self.assertRaises(ConnectionRefusedError):      # the wrapper's relay: "not reachable"
            c.connect(self.socket_path())
        c.close()
        self.assertFalse(self.svc.tick())                      # no intent: OFF
        self.assertFalse(os.path.lexists(self.socket_path()))
        self.assertTrue(os.path.isdir(os.path.dirname(self.socket_path())))   # the bind source stays

    def test_off_after_on_leaves_no_socket_even_if_one_reappears(self):
        self.deliver(self.intent(notAfter=self.now + 60_000))
        self.assertTrue(self.svc.tick())
        self.now += 60_000
        self.assertFalse(self.svc.tick())
        leave_stale_socket(self.socket_path())
        self.assertFalse(self.svc.tick())
        self.assertFalse(os.path.lexists(self.socket_path()))

    def test_only_a_socket_is_ever_removed(self):
        path = self.socket_path()
        os.makedirs(os.path.dirname(path), mode=0o711)
        with open(path, "w") as f:
            f.write("not a socket")
        with self.assertRaises(Refused) as e:
            self.svc.tick()
        self.assertEqual(e.exception.code, "panel_socket_path_taken")
        self.assertTrue(os.path.isfile(path))
        os.unlink(path)
        os.symlink(os.path.join(self.d, "elsewhere"), path)
        with self.assertRaises(Refused):
            self.svc.tick()
        self.assertTrue(os.path.islink(path))

    def runc(self, listing, rc=0):
        calls = []

        def run(_cfg, *args, **_kw):
            calls.append(args)
            out = listing if args[:1] == ("list",) else ""
            return subprocess.CompletedProcess(args, rc if args[:1] == ("list",) else 0, out, "")
        return calls, run

    def test_serve_clears_a_stale_socket_and_reaps_leftover_launches_at_startup(self):
        self.cfg.update(claudePanel={})
        leave_stale_socket(self.socket_path())
        bundles = os.path.join(self.cfg.runDir, "panel-runtime")
        for name in ("0123456789ab", "keep-me"):
            os.makedirs(os.path.join(bundles, name))
        listing = json.dumps([{"id": "ezil-panel-0123456789ab"}, {"id": "ezil-desktop"}, {"id": "ezil-panel-XYZ"},
                              {"id": "ezil-panel-0123456789abc"}, "junk"])
        calls, run = self.runc(listing)
        stop = threading.Event()
        stop.set()
        from ezil_host import edge
        with mock.patch.object(edge, "load_key", return_value=KEY), \
                mock.patch.object(panel_runtime, "netns_up", return_value="/unused"), \
                mock.patch.object(panel_runtime, "netns_down") as down, \
                mock.patch.object(desktop, "runc", side_effect=run):
            self.assertEqual(panel_service.serve(self.cfg, LEASE, stop, boot_id=BOOT, launcher=self.launcher), "panel stopped")
        self.assertFalse(os.path.lexists(self.socket_path()))
        self.assertEqual(calls, [("list", "--format", "json"), ("kill", "ezil-panel-0123456789ab", "KILL"),
                                 ("delete", "--force", "ezil-panel-0123456789ab")])
        self.assertEqual(sorted(os.listdir(bundles)), ["keep-me"])
        down.assert_called_once()
        self.assertIn("startup: cleared a stale socket or 1 leftover launch(es)", self.stderr.getvalue())

    def test_reap_is_a_no_op_without_leftovers_or_a_readable_listing(self):
        for listing, rc in (("null", 0), ("[]", 0), ("not json", 0), ('{"id": "ezil-panel-0123456789ab"}', 0),
                            (json.dumps([{"id": "ezil-panel-0123456789ab"}]), 1)):
            with self.subTest(listing=listing, rc=rc):
                calls, run = self.runc(listing, rc)
                self.assertEqual(panel_runtime.reap_stale(self.cfg, runc=run), [])
                self.assertEqual(calls, [("list", "--format", "json")])


class Reads(unittest.TestCase):
    def test_settings_are_opt_in_and_strict(self):
        self.assertIsNone(panel_service.settings(config.Config({})))
        self.assertEqual(panel_service.settings(config.Config({"claudePanel": {}})), panel_service.DEFAULTS)
        self.assertEqual(panel_service.settings(config.Config({"claudePanel": {"maxTokens": 64000}}))["maxTokens"], 64000)
        for bad in ({"maxTokens": "1"}, {"maxTokens": 0}, {"other": 1}, {"forwarderPort": 70000}, {"memoryMiB": True}):
            with self.assertRaises(Refused, msg=bad):
                panel_service.settings(config.Config({"claudePanel": bad}))

    def test_os_proxy_route_comes_from_the_validated_relay_config(self):
        base = "https://aws-8443-guac-abc-def-aws.example.ezil.work"
        conf = {"v": 1, "expiresAt": 123, "ai": {"baseUrl": base + "/ai/v1", "proxyToken": PROXY_TOKEN}}
        with mock.patch.object(desktop, "read_desktop_config", return_value=conf):
            self.assertEqual(panel_service.os_proxy_route(config.Config({}), 1), (base, PROXY_TOKEN, 123))
        for c in (None, {"v": 1, "expiresAt": 1}):
            with mock.patch.object(desktop, "read_desktop_config", return_value=c):
                self.assertIsNone(panel_service.os_proxy_route(config.Config({}), 1))

    def test_the_cli_counts_only_as_the_published_root_0755_regular_file(self):
        d = tempfile.mkdtemp(prefix="ezil-panel-cli-")
        self.addCleanup(shutil.rmtree, d, True)
        cfg = config.Config({"stateDir": d})
        store = vendor_cli.store_dir(cfg, A, 3)
        path = os.path.join(store, vendor_cli.MEMBER)
        self.assertFalse(panel_service.cli_published(cfg, LEASE))
        os.makedirs(store)
        with open(path, "wb") as f:
            f.write(b"\x7fELF")
        os.chmod(path, 0o644)
        self.assertFalse(panel_service.cli_published(cfg, LEASE))
        os.chmod(path, 0o755)
        self.assertTrue(panel_service.cli_published(cfg, LEASE))
        os.rename(path, path + ".real")
        os.symlink(path + ".real", path)
        self.assertFalse(panel_service.cli_published(cfg, LEASE))
        self.assertFalse(panel_service.cli_published(cfg, {"computerId": "x", "generation": 3}))

    def test_a_published_2_1_337_cli_alone_turns_the_panel_on_and_two_published_versions_do_not(self):
        d = tempfile.mkdtemp(prefix="ezil-panel-cli-")
        self.addCleanup(shutil.rmtree, d, True)
        cfg = config.Config({"stateDir": d})

        def publish(version):
            store = vendor_cli.store_dir(cfg, A, 3, version)
            os.makedirs(store)
            path = os.path.join(store, vendor_cli.MEMBER)
            with open(path, "wb") as f:
                f.write(b"\x7fELF")
            os.chmod(path, 0o755)
        publish("2.1.337")
        self.assertTrue(panel_service.cli_published(cfg, LEASE))
        self.assertEqual(vendor_cli.published_version(cfg, A, 3), "2.1.337")
        publish(vendor_cli.VERSION)
        # Ambiguous: provision keeps only the bound version, so two copies mean an unknown desktop binding.
        self.assertFalse(panel_service.cli_published(cfg, LEASE))
        self.assertIsNone(vendor_cli.published_version(cfg, A, 3))

    def test_desktop_namespaces_only_for_a_running_container(self):
        cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))

        def state(doc, rc=0):
            return mock.patch.object(desktop, "runc", return_value=subprocess.CompletedProcess([], rc, json.dumps(doc), ""))
        with state({"status": "running", "pid": os.getpid()}):
            self.assertEqual(panel_service.container_namespaces(cfg), pc.namespaces_of(os.getpid()))
        for doc, rc in (({"status": "stopped", "pid": os.getpid()}, 0), ({"status": "running", "pid": 1}, 0),
                        ({"status": "running", "pid": "7"}, 0), ({"status": "running", "pid": os.getpid()}, 1)):
            with state(doc, rc):
                self.assertIsNone(panel_service.container_namespaces(cfg), doc)

    def test_serve_does_nothing_on_a_host_that_is_not_opted_in(self):
        stop = threading.Event()
        with mock.patch.object(panel_runtime, "netns_up", side_effect=AssertionError("must not run")):
            self.assertIn("not opted in", panel_service.serve(config.Config({}), LEASE, stop))
            self.assertIn("not a computer", panel_service.serve(config.Config({"claudePanel": {}}),
                                                                  {"generation": 1, "leaseEpoch": 1}, stop))


if __name__ == "__main__":
    unittest.main()
