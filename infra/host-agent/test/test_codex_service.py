#!/usr/bin/env python3
"""Offline unit tests for the managed Codex panel's host composition (codex_service.py). The gate,
grant, desktop and live-launch count are fakes; the mock Gateway and the forwarder listen on
127.0.0.1. No network, no real keys:
  * OFF without a Codex intent, upstream or running desktop; a claude-* (pi1-shaped) intent never
    turns it on; OFF renders no CODEX_HOME and refuses launches;
  * ON forwards with the injected grant; a launch consumes one launch of the operation and renders
    the managed home bound to the forwarder port; a missing grant is 503 with no upstream call;
  * a used-up or ended intent drains (no launch, inline refusal) and ends after the window; a
    renewal rebinds in place, other models restart; a stopped desktop ends it at once;
  * the managed home never overwrites a directory it did not claim (a user's own auth.json).
Run: python3 -m unittest -q test_codex_service   (from infra/host-agent/test)."""
import http.client
import http.server
import io
import json
import os
import shutil
import socket
import stat
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import codex_forwarder as cf, codex_home as ch, codex_service as cs  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

SENTINEL = "ezg_SENTINEL_DO_NOT_LEAK_0123456789abcdefghijkl"
NOW = 1_800_000_000_000
COMPUTER, BOOT = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d", "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f"
OP1, OP2 = "11111111-2222-4333-8444-555555555555", "22222222-3333-4444-8555-666666666666"
SOL, ASTRA = "gpt-6.1-sol", "gpt-6-astra"
BINDING = {"computerId": COMPUTER, "generation": 3, "bootId": BOOT}


def intent(op=OP1, models=(SOL, ASTRA), not_after=NOW + 3_600_000, **over):
    return {"operationId": op, **BINDING, "models": list(models), "maxLaunches": 2, "notAfter": not_after, **over}


class Gate:
    """IntentGate's shape: current() / remaining() / authorize(), with launches counted per operation."""

    def __init__(self, clock):
        self.intent, self.used, self.clock = None, {}, clock

    def current(self):
        i = self.intent
        return i if i is not None and self.clock() < i["notAfter"] else None

    def remaining(self, i):
        return max(0, i["maxLaunches"] - self.used.get(i["operationId"], 0)), 32

    def authorize(self, model, operation_id=None, probe=False):
        i = self.current()
        if i is None:
            raise Refused("panel_not_authorized")
        if operation_id is not None and i["operationId"] != operation_id:
            raise Refused("panel_intent_other_operation")
        if model not in i["models"]:
            raise Refused("panel_intent_model")
        if self.remaining(i)[0] == 0:
            raise Refused("panel_intent_exhausted")
        self.used[i["operationId"]] = self.used.get(i["operationId"], 0) + 1
        return i


class Gateway:
    def __init__(self):
        self.calls, self.hold = [], threading.Event()
        self.hold.set()
        gw = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_POST(self):
                data = self.rfile.read(int(self.headers.get("content-length", "0")))
                gw.calls.append({"headers": {k.lower(): v for k, v in self.headers.items()}, "body": data})
                gw.hold.wait(10)
                payload = b"data: {\"type\":\"response.completed\"}\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.server.daemon_threads = True
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self):
        self.hold.set()
        self.server.shutdown()
        self.server.server_close()


class Base(unittest.TestCase):
    def setUp(self):
        self.stderr = io.StringIO()
        p = mock.patch.object(sys, "stderr", self.stderr)
        p.start()
        self.addCleanup(p.stop)
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.now = NOW
        self.gate = Gate(lambda: self.now)
        self.gw = Gateway()
        self.addCleanup(self.gw.close)
        self.grant = (SENTINEL, NOW + 600_000)
        self.desktop, self.launches, self.ports, self.records = {"pid": "1", "mnt": "1"}, 0, [], []
        self.home = os.path.join(self.tmp, "state", "codex-panel", COMPUTER, "g3", "home")
        self.svc = self.make()
        self.addCleanup(self.svc.stop)

    def listen(self, netns_path, port):
        self.assertEqual((netns_path, port), ("/run/netns/test", 8788))
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.bind(("127.0.0.1", 0))
        s.listen(8)
        self.ports.append(s.getsockname()[1])
        return s

    def make(self, upstream=None, **conf):
        return cs.CodexPanelService(BINDING, cs.settings(conf), gate=self.gate, grant_provider=lambda: self.grant,
                                    upstream=self.gw.origin if upstream is None else upstream, home=self.home,
                                    netns_path="/run/netns/test", namespaces=lambda: self.desktop,
                                    live_launches=lambda: self.launches, clock_ms=lambda: self.now,
                                    log=lambda m: None, meter=self.records.append, listen=self.listen)

    def post(self, model=SOL):
        conn = http.client.HTTPConnection("127.0.0.1", self.ports[-1], timeout=10)
        conn.request("POST", "/v1/responses", body=json.dumps({"model": model, "input": []}),
                     headers={"content-type": "application/json", "authorization": "Bearer placeholder"})
        r = conn.getresponse()
        out = (r.status, r.read())
        conn.close()
        return out

    def assertRefusesLaunch(self):
        with self.assertRaises(Refused) as e:
            self.svc.launch_env()
        self.assertEqual(e.exception.code, "codex_not_authorized")


class OnOff(Base):
    def test_off_without_an_intent_renders_nothing_and_refuses_launches(self):
        self.assertFalse(self.svc.tick())
        self.assertIsNone(self.svc.active)
        self.assertRefusesLaunch()
        self.assertFalse(os.path.exists(self.home))

    def test_a_claude_intent_never_opens_codex(self):
        self.gate.intent = intent(models=("claude-sonnet-5-5", "claude-haiku-5-5"))
        self.assertFalse(self.svc.tick())
        self.gate.intent = intent(models=(SOL, "claude-haiku-5-5"))
        self.assertFalse(self.svc.tick())
        self.gate.intent = {**intent(), "models": {"foreground": SOL, "small": ASTRA}}   # pi1's dict shape
        self.assertFalse(self.svc.tick())

    def test_off_for_another_boot_without_upstream_or_without_a_running_desktop(self):
        self.gate.intent = intent(bootId="00000000-0000-4000-8000-000000000000")
        self.assertFalse(self.svc.tick())
        self.gate.intent = intent()
        self.desktop = None
        self.assertFalse(self.svc.tick())
        self.desktop = {"pid": "1", "mnt": "1"}
        svc = self.make(upstream="")
        self.addCleanup(svc.stop)
        self.assertFalse(svc.tick())

    def test_on_forwards_with_the_grant_and_a_launch_renders_the_managed_home(self):
        self.gate.intent = intent()
        self.assertTrue(self.svc.tick())
        status, raw = self.post()
        self.assertEqual(status, 200, raw)
        self.assertEqual(self.gw.calls[0]["headers"]["authorization"], f"Bearer {SENTINEL}")
        env = self.svc.launch_env()
        self.assertEqual(set(env), {"CODEX_HOME", ch.ENV_KEY})
        self.assertEqual(env["CODEX_HOME"], cs.RUNTIME_HOME)
        self.assertTrue(env[ch.ENV_KEY].startswith(ch.PLACEHOLDER_PREFIX))
        self.assertEqual(self.gate.used, {OP1: 1})
        with open(os.path.join(self.home, ch.CONFIG)) as f:
            text = f.read()
        self.assertIn('base_url = "http://127.0.0.1:8788/v1"', text)
        self.assertIn(f'model = "{SOL}"', text)
        self.assertNotIn(SENTINEL, text + self.stderr.getvalue() + json.dumps(self.records))

    def test_a_missing_grant_is_503_with_no_upstream_call(self):
        self.gate.intent = intent()
        self.svc.tick()
        self.grant = None
        status, raw = self.post()
        self.assertEqual(status, 503)
        self.assertIn(b"codex_grant_unavailable", raw)
        self.assertEqual(self.gw.calls, [])

    def test_another_model_is_refused_inline(self):
        self.gate.intent = intent()
        self.svc.tick()
        status, raw = self.post(model="gpt-other")
        self.assertEqual((status, raw.decode()), (cf.INLINE_STATUS, cf.INLINE_REFUSALS["model_not_allowed"]))
        self.assertEqual(self.gw.calls, [])


class Lifecycle(Base):
    def test_a_used_up_intent_admits_no_launch_and_is_off_without_running_launches(self):
        self.gate.intent = intent()
        self.svc.tick()
        self.svc.launch_env()
        self.svc.launch_env()
        self.assertFalse(self.svc.tick())
        self.assertIsNone(self.svc.active)
        self.assertRefusesLaunch()

    def test_an_empty_probe_budget_never_keeps_codex_off(self):
        self.gate.remaining = lambda i: (2, 0)
        self.gate.intent = intent()
        self.assertTrue(self.svc.tick())

    def test_a_used_up_intent_keeps_running_launches_turns_in_its_window(self):
        self.gate.intent = intent()
        self.svc.tick()
        self.launches = 1
        self.gate.used[OP1] = 2
        self.assertFalse(self.svc.tick())
        self.assertRefusesLaunch()
        self.assertEqual(self.post()[0], 200)

    def test_expiry_refuses_new_turns_inline_and_ends_after_the_window(self):
        self.gate.intent = intent()
        self.svc.tick()
        self.launches = 1
        self.now = NOW + 3_600_000
        self.assertFalse(self.svc.tick())
        status, raw = self.post()
        self.assertEqual((status, raw.decode()), (cf.INLINE_STATUS, cf.INLINE_REFUSALS["codex_not_authorized"]))
        self.assertEqual(self.gw.calls, [])
        self.now += cs.RENEW_WINDOW_MS - 1
        self.svc.tick()
        self.assertIsNotNone(self.svc.active)
        self.now += 1
        self.svc.tick()
        self.assertIsNone(self.svc.active)

    def test_an_admitted_stream_gets_the_bounded_extra(self):
        self.gate.intent = intent()
        self.svc.tick()
        self.launches = 1
        self.gw.hold.clear()
        t = threading.Thread(target=self.post)
        t.start()
        for _ in range(500):
            if self.svc.active["forwarder"].in_flight():
                break
            threading.Event().wait(0.01)
        self.now = NOW + 3_600_000
        self.svc.tick()
        self.now += cs.RENEW_WINDOW_MS
        self.svc.tick()
        self.assertIsNotNone(self.svc.active, "a stream in flight keeps it past the window")
        self.now += cs.IN_FLIGHT_MAX_MS
        self.svc.tick()
        self.assertIsNone(self.svc.active)
        self.gw.hold.set()
        t.join(10)

    def test_renewal_rebinds_in_place_and_the_budget_is_fresh(self):
        self.gate.intent = intent()
        self.svc.tick()
        fw = self.svc.active["forwarder"]
        self.svc.launch_env()
        self.svc.launch_env()
        self.launches = 1
        self.assertFalse(self.svc.tick())
        self.gate.intent = intent(op=OP2)
        self.assertTrue(self.svc.tick())
        self.assertIs(self.svc.active["forwarder"], fw)
        self.assertEqual(fw.session["operationId"], OP2)
        self.svc.launch_env()
        self.assertEqual(self.gate.used, {OP1: 2, OP2: 1})

    def test_other_models_restart_the_forwarder(self):
        self.gate.intent = intent()
        self.svc.tick()
        fw = self.svc.active["forwarder"]
        self.gate.intent = intent(op=OP2, models=(ASTRA,))
        self.assertTrue(self.svc.tick())
        self.assertIsNot(self.svc.active["forwarder"], fw)
        self.assertEqual(len(self.ports), 2)

    def test_a_stopped_desktop_ends_it_at_once(self):
        self.gate.intent = intent()
        self.svc.tick()
        self.launches = 1
        self.now = NOW + 3_600_000
        self.desktop = None
        self.svc.tick()
        self.assertIsNone(self.svc.active)


class SignIn(Base):
    def test_a_users_own_codex_home_is_never_overwritten(self):
        os.makedirs(self.home)
        with open(os.path.join(self.home, "auth.json"), "w") as f:
            f.write('{"own": true}')
        self.gate.intent = intent()
        self.svc.tick()
        with self.assertRaises(Refused) as e:
            self.svc.launch_env()
        self.assertEqual(e.exception.code, "codex_home_not_managed")
        self.assertEqual(sorted(os.listdir(self.home)), ["auth.json"])

    def test_the_managed_home_is_per_computer_on_the_host_state_dir(self):
        cfg = types.SimpleNamespace(stateDir="/var/lib/ezil-host")
        self.assertEqual(cs.home_dir(cfg, COMPUTER, 3), f"/var/lib/ezil-host/codex-panel/{COMPUTER}/g3/home")
        with self.assertRaises(Refused):
            cs.home_dir(cfg, "../x", 3)


class Settings(unittest.TestCase):
    def test_defaults_and_strict_values(self):
        self.assertEqual(cs.settings(), {"forwarderPort": 8788, "maxInFlight": 1, "intervalSeconds": 5,
                                         "memoryMiB": 1536, "pidsLimit": 512})
        for bad in ({"forwarderPort": 8787}, {"forwarderPort": 70000}, {"maxInFlight": cf.MAX_IN_FLIGHT_CAP + 1},
                    {"maxInFlight": 0}, {"other": 1}, {"intervalSeconds": True}, {"gatewayOrigin": "ftp://x"},
                    {"gatewayOrigin": "http://gateway.example"}, {"gatewayOrigin": ""}, {"grantFixtureDir": "rel"},
                    {"memoryMiB": "1"}):
            with self.assertRaises(Refused, msg=bad):
                cs.settings(bad)
        ok = cs.settings({"gatewayOrigin": "https://ai-staging.ezil.work", "grantFixtureDir": "/etc/ezil-host/codex"})
        self.assertEqual(ok["gatewayOrigin"], "https://ai-staging.ezil.work")

    def test_from_the_host_config_and_never_the_claude_panels_port(self):
        cfg = types.SimpleNamespace(get=lambda k, d=None: {}.get(k, d))
        self.assertIsNone(cs.settings_from_cfg(cfg))
        conf = {"codexPanel": {"gatewayOrigin": "https://g.example"}, "claudePanel": {"forwarderPort": 9000}}
        cfg = types.SimpleNamespace(get=lambda k, d=None: conf.get(k, d))
        self.assertEqual(cs.settings_from_cfg(cfg)["forwarderPort"], 8788)
        conf["codexPanel"]["forwarderPort"] = 9000
        with self.assertRaises(Refused):
            cs.settings_from_cfg(cfg)
        conf["codexPanel"]["forwarderPort"] = 8787
        with self.assertRaises(Refused):
            cs.settings_from_cfg(cfg)


class Socket(Base):
    """With a socket factory: ON serves the per-boot codex socket, OFF and drain remove it."""

    def setUp(self):
        super().setUp()
        self.sock_path = os.path.join(self.tmp, "run", "codex-panel", "g3-x", "panel.sock")
        os.makedirs(os.path.dirname(self.sock_path))
        self.ready, self.catalog_ok = True, True
        self.svc = self.make_socketed()
        self.addCleanup(self.svc.stop)

    def catalog(self, models):
        if not self.catalog_ok:
            raise Refused("codex_catalog_digest_mismatch")
        return None

    def make_socketed(self):
        return cs.CodexPanelService(BINDING, cs.settings({}), gate=self.gate, grant_provider=lambda: self.grant,
                                    upstream=self.gw.origin, home=self.home, netns_path="/run/netns/test",
                                    namespaces=lambda: self.desktop, clock_ms=lambda: self.now, log=lambda m: None,
                                    meter=self.records.append, listen=self.listen, socket_path=self.sock_path,
                                    launcher=lambda *a: None, guest_ready=lambda: self.ready,
                                    catalog_source=self.catalog, live_boot_id=lambda: BOOT)

    def served(self):
        return os.path.exists(self.sock_path) and stat.S_ISSOCK(os.lstat(self.sock_path).st_mode)

    def test_on_serves_the_socket_and_an_ended_intent_removes_it(self):
        self.assertFalse(self.svc.tick())
        self.assertFalse(self.served())
        self.gate.intent = intent()
        self.assertTrue(self.svc.tick())
        self.assertTrue(self.served())
        self.assertEqual(self.svc.active["server"].protocol, cs.codex_launch.PROTOCOL)
        self.now = NOW + 3_600_000
        self.assertFalse(self.svc.tick())
        self.assertFalse(self.served())
        self.assertIsNone(self.svc.active, "no running launch: OFF at once")

    def test_no_verified_guest_tree_or_no_pinned_catalog_entry_is_off(self):
        self.gate.intent = intent()
        self.ready = False
        self.assertFalse(self.svc.tick())
        self.assertFalse(self.served())
        self.ready, self.catalog_ok = True, False
        self.assertFalse(self.svc.tick())
        self.assertFalse(self.served())
        self.catalog_ok = True
        self.assertTrue(self.svc.tick())

    def test_a_leftover_socket_is_removed_when_off(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(self.sock_path)
        s.close()
        self.assertTrue(self.served())
        self.assertFalse(self.svc.tick())
        self.assertFalse(self.served())

    def test_renewal_rebinds_the_server_in_place(self):
        self.gate.intent = intent()
        self.svc.tick()
        server = self.svc.active["server"]
        self.gate.intent = intent(op=OP2)
        self.assertTrue(self.svc.tick())
        self.assertIs(self.svc.active["server"], server)
        self.assertEqual(server.operation_id, OP2)

    def test_a_stopped_desktop_ends_the_server(self):
        self.gate.intent = intent()
        self.svc.tick()
        server = self.svc.active["server"]
        self.desktop = None
        self.assertFalse(self.svc.tick())
        self.assertFalse(server.accepting)
        self.assertFalse(self.served())


class Serve(unittest.TestCase):
    def cfg(self, tmp, **extra):
        from ezil_host import config
        cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        cfg.update(stateDir=os.path.join(tmp, "state"), runDir=os.path.join(tmp, "run"), **extra)
        os.makedirs(cfg.runDir)
        return cfg

    def test_off_without_opt_in_gateway_or_computer_lease_and_nothing_is_started(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        stop = threading.Event()
        lease = {"computerId": COMPUTER, "generation": 3, "leaseEpoch": 7}
        with mock.patch.object(cs.panel_runtime, "netns_up", side_effect=AssertionError("must not run")):
            self.assertIn("not opted in", cs.serve(self.cfg(tmp), lease, stop))
            shutil.rmtree(os.path.join(tmp, "run"))
            self.assertIn("no gatewayOrigin", cs.serve(self.cfg(tmp, codexPanel={}), lease, stop))
            shutil.rmtree(os.path.join(tmp, "run"))
            self.assertIn("not a computer", cs.serve(self.cfg(tmp, codexPanel={"gatewayOrigin": "https://g.example"}),
                                                     {"kind": "pool"}, stop))

    def test_startup_clears_a_stale_socket_reaps_only_codex_and_tears_its_own_netns_down(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        cfg = self.cfg(tmp, codexPanel={"gatewayOrigin": "https://g.example", "intervalSeconds": 1})
        lease = {"computerId": COMPUTER, "generation": 3, "leaseEpoch": 7}
        path = cs.socket_path(cfg, lease, BOOT)
        os.makedirs(os.path.dirname(path))
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(path)
        s.close()
        stop = threading.Event()
        stop.set()
        from ezil_host import edge
        with mock.patch.object(cs.panel_runtime, "netns_up", return_value="/unused") as up, \
                mock.patch.object(cs.panel_runtime, "netns_down") as down, \
                mock.patch.object(cs.panel_runtime, "reap_stale", return_value=[]) as reap, \
                mock.patch.object(cs.panel_service, "container_namespaces", return_value=None), \
                mock.patch.object(edge, "load_key", return_value=b"k" * 32):
            out = cs.serve(cfg, lease, stop, boot_id=BOOT, launcher=lambda *a: None, grant_provider=lambda: None)
        self.assertEqual(out, "codex panel stopped")
        up.assert_called_once_with("ezil-codex-panel")
        down.assert_called_once_with("ezil-codex-panel")
        self.assertIs(reap.call_args.kwargs["profile"], cs.codex_launch.RUNTIME)
        self.assertFalse(os.path.exists(path))
        self.assertTrue(os.path.isdir(os.path.dirname(path)), "the bind source directory stays")

    def test_the_grant_source_is_the_app_unless_a_fixture_dir_is_configured(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        cfg = self.cfg(tmp, enrollUrl="https://app.example.org/api/compute/aws/enroll")
        lease = {"computerId": COMPUTER, "generation": 3, "leaseEpoch": 7}
        conf = cs.settings({"gatewayOrigin": "https://g.example"})
        src = cs.grant_source(cfg, lease, conf, b"k" * 32, cfg.runDir)
        self.assertIsInstance(src, cs.codex_grant.AppRenewalSource)
        self.assertEqual(src.url, "https://app.example.org/api/compute/aws/codex-grant")
        conf = cs.settings({"gatewayOrigin": "https://g.example", "grantFixtureDir": os.path.join(tmp, "fx")})
        self.assertIsInstance(cs.grant_source(cfg, lease, conf, b"k" * 32, cfg.runDir), cs.codex_grant.ExchangeSource)


if __name__ == "__main__":
    unittest.main()
