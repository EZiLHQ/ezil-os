#!/usr/bin/env python3
"""The `codeBrowser` handshake between the Worker (worker/src/aws-ice.ts) and this host: the agent
advertises that it accepts the optional key and its `sessions` field, reports whether the running
desktop spec turned Code's Browser tool and its session verbs on, and never restarts a running desktop
for them; a signed push with a bad key is refused and nothing is stored; the edge passes those four
booleans and nothing else.
Run: python3 -m unittest -v test_code_browser_handshake   (from infra/host-agent/test)."""
import json
import os
import sys
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
sys.path.insert(0, HERE)
from ezil_host import agent as agentmod, desktop, edge  # noqa: E402
from test_code_browser import CODE, STAGE, STAGE_ENROLL  # noqa: E402
from test_edge import LEASE  # noqa: E402
from test_ice import relay_config, scratch  # noqa: E402


class AgentHandshake(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        self.a = agentmod.Agent(self.cfg, {"generation": 1, "leaseEpoch": 2}, log=lambda _: None)

    def test_status_advertises_both_keys_and_reports_the_running_spec(self):
        status = self.a._desktop_status(time.time())
        self.assertEqual((status["codeBrowser"], status["codeBrowserConfigured"]), (True, False))
        self.assertEqual((status["codeBrowserSessions"], status["codeBrowserSessionsConfigured"]), (True, False))
        desktop.build_spec(self.cfg, dict(LEASE), desktop_config=relay_config(codeBrowser=desktop.code_browser_config(CODE)))
        status = self.a._desktop_status(time.time())
        self.assertEqual((status["codeBrowserConfigured"], status["codeBrowserSessionsConfigured"]), (True, False))
        sessions = desktop.code_browser_config({**CODE, "sessions": True})
        desktop.build_spec(self.cfg, dict(LEASE), desktop_config=relay_config(codeBrowser=sessions))
        status = self.a._desktop_status(time.time())
        self.assertEqual((status["codeBrowserConfigured"], status["codeBrowserSessionsConfigured"]), (True, True))
        self.assertNotIn("docs.example.com", json.dumps(status), "never the config itself")

    def test_the_key_never_restarts_a_running_desktop(self):
        desktop.write_ice_state(self.cfg, "applied")
        ai = {"baseUrl": "https://aws-8443-guac-abcdef0123456789-fedcba9876543210-aws.ezil.work/ai/v1", "proxyToken": "cd" * 32}
        for code, over in ((desktop.code_browser_config(CODE), {}), (desktop.code_browser_config({**CODE, "sessions": True}), {}),
                           (desktop.code_browser_config({**CODE, "sessions": True}), {"ai": ai})):
            with self.subTest(code=code, ai=bool(over)), mock.patch.object(self.a, "_desktop_state", return_value="running"):
                desktop.build_spec(self.cfg, dict(LEASE), desktop_config=relay_config(**over))
                self.assertEqual(self.a._accept_relay(relay_config(codeBrowser=code, **over))["state"], "already_running")
                self.assertFalse(self.a.restart_request)
                self.assertFalse(desktop.ai_configured(self.cfg, "codeBrowser"), "the running spec is left as it is")
                # The stored config carries it to the desktop's next start.
                stored = desktop.read_desktop_config(self.cfg, int(time.time() * 1000))
                self.assertEqual(stored["codeBrowser"], code)

    def test_a_signed_push_with_a_bad_key_is_refused_and_nothing_stored(self):
        msg = {"op": "ice", "config": relay_config(codeBrowser={"origins": ["http://127.0.0.1:9222"]}),
               "leaseEpoch": 2, "ts": time.time(), "seq": 1}
        msg["mac"] = agentmod.sign(self.a.key, msg)
        answer = self.a.handle(json.dumps(msg).encode())
        self.assertEqual(answer, {"ok": False, "error": "ice_config_invalid"})
        self.assertFalse(os.path.exists(os.path.join(self.cfg.runDir, desktop.DESKTOP_CONFIG)))

    def test_edge_status_passes_the_four_booleans_only(self):
        e = object.__new__(edge.Edge)
        e.seq = mock.Mock()
        e.seq.send.return_value = {"ok": True, "codeBrowser": True, "codeBrowserConfigured": False,
                                   "codeBrowserSessions": True, "codeBrowserSessionsConfigured": True,
                                   "codeBrowserOrigins": [STAGE]}
        with mock.patch.object(edge, "_reply") as reply:
            e._agent(None, "desktop_status")
        status = reply.call_args.args[2]
        self.assertEqual((status["codeBrowser"], status["codeBrowserConfigured"]), (True, False))
        self.assertEqual((status["codeBrowserSessions"], status["codeBrowserSessionsConfigured"]), (True, True))
        self.assertNotIn("codeBrowserOrigins", status)


if __name__ == "__main__":
    unittest.main()
