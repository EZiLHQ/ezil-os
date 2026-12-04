#!/usr/bin/env python3
"""The signed AWS browser route a Browser Preview link would ride, end to end on one loopback: the REAL
Worker `handleAwsBrowserHost` (worker/src/aws-origin.ts, driven by aws_browser_route_driver.ts under bun)
fetching through the REAL host edge and agent, in front of stub desktop ports.

  * the owner's preview cookie and this lease's tunnel record reach the app preview port (3002) and
    code-server's own `/proxy/3000/` path on the Code origin (8443), and nothing else is touched;
  * another computer's cookie, no cookie, a stale lease epoch or an unverified origin reach no desktop port;
  * port 3000 has no origin of its own: the Worker routes no `aws-3000-` host and the edge refuses `/__p/3000`;
  * a control path asked of a browser host stays a desktop path (`/__p/8443/__ezil/...`), never a host control;
  * /preview-bootstrap refuses another computer's token and an off-origin `path`.
Needs the production port numbers, so it runs only inside a disposable network namespace with
EZIL_EDGE_FIXED_PORTS=1 (test-edge.sh), and needs bun for the Worker half.
Run: unshare -n sh -c 'ip link set lo up && EZIL_EDGE_FIXED_PORTS=1 python3 -m unittest -v test_aws_browser_route'"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
sys.path.insert(0, HERE)
from ezil_host import agent as agentmod, config, edge  # noqa: E402
from test_edge import KEY, LEASE, V, Upstream, gw_header, raw  # noqa: E402

SID = "guac-0a0a0a0a0a0a0a0a-0b0b0b0b0b0b4b0b"
OTHER_SID = "guac-0c0c0c0c0c0c0c0c-0d0d0d0d0d0d4d0d"
ZONE, ZONE_ROOT = "origin.example.net", "preview.example.org"
SECRET = "synthetic-preview-secret-for-local-route-test"
DRIVER = os.path.join(HERE, "aws_browser_route_driver.ts")
BUN = shutil.which("bun")


@unittest.skipUnless(os.environ.get("EZIL_EDGE_FIXED_PORTS") == "1" and BUN,
                     "needs production ports in a disposable netns (EZIL_EDGE_FIXED_PORTS=1) and bun")
class AwsBrowserRoute(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-aws-route-")
        state, run = os.path.join(self.tmp, "state"), os.path.join(self.tmp, "run")
        os.makedirs(state, mode=0o700)
        os.makedirs(run, mode=0o700)
        with open(os.path.join(state, "control.key"), "wb") as f:
            f.write(KEY)
        self.ports = {p: Upstream(p) for p in (3000, 3002, 8443, 8181)}
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(stateDir=state, runDir=run, edgePort=0, edgeBind="127.0.0.1", edgeUpstreamHost="127.0.0.1",
                        sandboxId=SID, zone=ZONE_ROOT)               # edgePorts: the production default
        self.agent = agentmod.Agent(self.cfg, LEASE, log=lambda m: None)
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
        self.edge_port = addr["a"][1]

    def tearDown(self):
        self.edge_stop.set()
        self.agent_stop.set()
        for up in self.ports.values():
            up.close()
        time.sleep(0.6)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def drive(self, *cases):
        record = {"computerId": LEASE["computerId"], "sandboxId": SID, "generation": LEASE["generation"],
                  "leaseEpoch": LEASE["leaseEpoch"], "instanceId": "i-0123456789abcdef0", "region": "us-east-1",
                  "publicIp": "192.0.2.1", "tunnelId": "t-1", "dnsRecordId": "d-1",
                  "hostname": f"c-{SID}-g1-e2.{ZONE}", "controlKey": V["controlKeyBase64"], "createdAt": 1,
                  "originVerified": True}
        job = {"edgePort": self.edge_port, "zone": ZONE, "zoneRoot": ZONE_ROOT, "secret": SECRET,
               "record": record, "cases": list(cases)}
        out = subprocess.run([BUN, DRIVER], input=json.dumps(job), capture_output=True, text=True, timeout=60, cwd=HERE)
        self.assertEqual(out.returncode, 0, out.stderr[-2000:])
        return {r["name"]: r for r in map(json.loads, out.stdout.splitlines())}

    def seen(self, port):
        return [r.split(b"\r\n", 1)[0].decode() for r in self.ports[port].requests]

    def test_owner_and_current_lease_reach_the_preview_port_and_codes_proxy_path_only(self):
        r = self.drive({"name": "app", "port": 3002, "path": "/index.html?x=1", "cookieSandbox": SID},
                       {"name": "wrapped", "port": 8443, "path": "/proxy/3000/page?q=1", "cookieSandbox": SID,
                        "headers": {"accept": "application/json"}})
        self.assertEqual((r["app"]["status"], r["app"]["body"]), (200, "upstrm!"))
        self.assertEqual(r["app"]["originCalls"], [f"c-{SID}-g1-e2.{ZONE}/__p/3002/index.html"])
        self.assertEqual(self.seen(3002), ["GET /index.html?x=1 HTTP/1.1"])
        self.assertEqual((r["wrapped"]["status"], r["wrapped"]["body"]), (200, "upstrm!"))
        self.assertEqual(self.seen(8443), ["GET /proxy/3000/page?q=1 HTTP/1.1"], "code-server's own proxy path")
        self.assertEqual(self.seen(3000), [], "the edge never reaches 3000 itself")

    def test_wrong_owner_no_cookie_stale_lease_or_unverified_origin_reach_nothing(self):
        r = self.drive({"name": "other_owner", "port": 3002, "path": "/", "cookieSandbox": OTHER_SID},
                       {"name": "no_cookie", "port": 3002, "path": "/"},
                       {"name": "stale_epoch", "port": 3002, "path": "/", "cookieSandbox": SID, "record": {"leaseEpoch": 1}},
                       {"name": "old_generation", "port": 3002, "path": "/", "cookieSandbox": SID, "record": {"generation": 2}},
                       {"name": "unverified", "port": 3002, "path": "/", "cookieSandbox": SID, "record": {"originVerified": False}},
                       {"name": "no_tunnel", "port": 3002, "path": "/", "cookieSandbox": SID, "record": None},
                       {"name": "other_owner_code", "port": 8443, "path": "/proxy/3000/", "cookieSandbox": OTHER_SID,
                        "headers": {"accept": "application/json"}})
        for name in ("other_owner", "no_cookie"):
            self.assertEqual((r[name]["status"], json.loads(r[name]["body"])["error"]), (401, "aws_preview_auth_required"), name)
            self.assertEqual(r[name]["originCalls"], [], name)
        for name in ("stale_epoch", "old_generation"):
            self.assertEqual(len(r[name]["originCalls"]), 1, name)      # signed for its own epoch: the edge refuses it
            self.assertGreaterEqual(r[name]["status"], 400, name)
        for name in ("unverified", "no_tunnel"):
            self.assertGreaterEqual(r[name]["status"], 500, name)
            self.assertEqual(r[name]["originCalls"], [], name)
        self.assertNotEqual(r["other_owner_code"]["body"], "upstrm!")
        for port in self.ports:
            self.assertEqual(self.seen(port), [], port)

    def test_port_3000_has_no_origin_of_its_own(self):
        r = self.drive({"name": "direct", "port": 3000, "path": "/", "cookieSandbox": SID})
        self.assertFalse(r["direct"]["routed"], "the Worker claims no aws-3000- host")
        path = "/__p/3000/"
        answer = raw(self.edge_port, f"GET {path} HTTP/1.1\r\nHost: x\r\nx-ezil-gw: {gw_header('GET', path)}\r\n\r\n".encode())
        self.assertIn(b" 404 ", answer.split(b"\r\n", 1)[0])
        self.assertEqual(self.seen(3000), [])

    def test_a_control_path_on_a_browser_host_stays_a_desktop_path(self):
        r = self.drive({"name": "stop", "port": 8443, "path": "/__ezil/control/stop", "method": "POST", "cookieSandbox": SID,
                        "headers": {"accept": "application/json"}},
                       {"name": "sidecar", "port": 3002, "path": "/__ezil/control/profile-browser/" + "0" * 64,
                        "method": "POST", "cookieSandbox": SID})
        self.assertEqual(r["stop"]["originCalls"], [f"c-{SID}-g1-e2.{ZONE}/__p/8443/__ezil/control/stop"])
        self.assertEqual(r["sidecar"]["originCalls"], [f"c-{SID}-g1-e2.{ZONE}/__p/3002/__ezil/control/profile-browser/" + "0" * 64])
        self.assertEqual(self.seen(8443), ["POST /__ezil/control/stop HTTP/1.1"])
        self.assertFalse(os.path.exists(os.path.join(self.cfg.runDir, "stopping")), "the agent never stopped")

    def test_bootstrap_refuses_another_computers_token_and_off_origin_paths(self):
        r = self.drive({"name": "ok", "port": 3002, "path": "/preview-bootstrap?path=%2Fproxy%2Fapp%3Fq%3D1", "bootstrapSandbox": SID},
                       {"name": "other", "port": 3002, "path": "/preview-bootstrap?path=%2F", "bootstrapSandbox": OTHER_SID},
                       {"name": "escape", "port": 3002, "path": "/preview-bootstrap?path=%2F%2Fevil.example%2F", "bootstrapSandbox": SID},
                       {"name": "dots", "port": 3002, "path": "/preview-bootstrap?path=%2F.%2F%2Fevil.example", "bootstrapSandbox": SID},
                       {"name": "absolute", "port": 3002, "path": "/preview-bootstrap?path=https%3A%2F%2Fevil.example%2F",
                        "bootstrapSandbox": SID})
        self.assertEqual((r["ok"]["status"], r["ok"]["location"], r["ok"]["setCookie"]), (302, "/proxy/app?q=1", True))
        self.assertEqual((r["other"]["status"], r["other"]["setCookie"]), (401, False))
        self.assertEqual((r["dots"]["status"], json.loads(r["dots"]["body"])["error"]), (400, "invalid_redirect"))
        for name in ("escape", "absolute"):
            self.assertEqual((r[name]["status"], r[name]["location"]), (302, "/"), f"{name}: this origin's root, never another host")
        for port in self.ports:
            self.assertEqual(self.seen(port), [], port)


if __name__ == "__main__":
    unittest.main()
