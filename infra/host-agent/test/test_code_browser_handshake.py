#!/usr/bin/env python3
"""The `codeBrowser` handshake between the Worker (worker/src/aws-ice.ts) and this host: the agent
advertises that it accepts the optional key, reports whether the running desktop spec turned Code's
Browser tool on, and restarts a running desktop that lacks it; a signed push with a bad key is refused
and nothing is stored; the edge passes the two booleans and nothing else.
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

    def test_status_advertises_the_key_and_reports_the_running_spec(self):
        status = self.a._desktop_status(time.time())
        self.assertEqual((status["codeBrowser"], status["codeBrowserConfigured"]), (True, False))
        desktop.build_spec(self.cfg, dict(LEASE), desktop_config=relay_config(codeBrowser=desktop.code_browser_config(CODE)))
        status = self.a._desktop_status(time.time())
        self.assertEqual((status["codeBrowser"], status["codeBrowserConfigured"]), (True, True))
        self.assertNotIn("docs.example.com", json.dumps(status), "never the config itself")

    def test_a_running_desktop_without_the_tool_restarts_to_pick_it_up(self):
        code = desktop.code_browser_config(CODE)
        desktop.write_ice_state(self.cfg, "applied")
        with mock.patch.object(self.a, "_desktop_state", return_value="running"):
            desktop.build_spec(self.cfg, dict(LEASE), desktop_config=relay_config())
            self.assertEqual(self.a._accept_relay(relay_config())["state"], "already_running")
            self.assertEqual(self.a._accept_relay(relay_config(codeBrowser=code))["state"], "restart_scheduled")
            desktop.build_spec(self.cfg, dict(LEASE), desktop_config=relay_config(codeBrowser=code))
            self.assertEqual(self.a._accept_relay(relay_config(codeBrowser=code))["state"], "already_running")

    def test_a_desktop_that_cannot_run_the_tool_is_not_restarted_again_for_it(self):
        code = desktop.code_browser_config(CODE)
        desktop.write_ice_state(self.cfg, "applied")
        for enroll, lease in (("https://os.ezil.work/api/compute/aws/enroll", dict(LEASE)),     # another app
                              (STAGE_ENROLL, {"generation": 1, "leaseEpoch": 0})):               # a warm desktop
            with self.subTest(enroll=enroll, lease=lease), \
                    mock.patch.object(self.a, "_desktop_state", return_value="running"):
                self.cfg.update(enrollUrl=enroll)
                desktop.build_spec(self.cfg, lease, desktop_config=relay_config(codeBrowser=code))
                self.assertFalse(desktop.ai_configured(self.cfg, "codeBrowser"))
                self.assertEqual(self.a._accept_relay(relay_config(codeBrowser=code))["state"], "already_running")
                self.assertFalse(self.a._desktop_status(time.time())["codeBrowserConfigured"])

    def test_a_signed_push_with_a_bad_key_is_refused_and_nothing_stored(self):
        msg = {"op": "ice", "config": relay_config(codeBrowser={"origins": ["http://127.0.0.1:9222"]}),
               "leaseEpoch": 2, "ts": time.time(), "seq": 1}
        msg["mac"] = agentmod.sign(self.a.key, msg)
        answer = self.a.handle(json.dumps(msg).encode())
        self.assertFalse(answer["ok"])
        self.assertFalse(os.path.exists(os.path.join(self.cfg.runDir, desktop.DESKTOP_CONFIG)))

    def test_edge_status_passes_the_two_booleans_only(self):
        e = object.__new__(edge.Edge)
        e.seq = mock.Mock()
        e.seq.send.return_value = {"ok": True, "codeBrowser": True, "codeBrowserConfigured": False, "codeBrowserOrigins": [STAGE]}
        with mock.patch.object(edge, "_reply") as reply:
            e._agent(None, "desktop_status")
        status = reply.call_args.args[2]
        self.assertEqual((status["codeBrowser"], status["codeBrowserConfigured"]), (True, False))
        self.assertNotIn("codeBrowserOrigins", status)


if __name__ == "__main__":
    unittest.main()
