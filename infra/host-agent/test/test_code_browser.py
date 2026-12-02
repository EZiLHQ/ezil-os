#!/usr/bin/env python3
"""Code's in-desktop Browser tool on an AWS host: the optional, default-off `codeBrowser` key of
the pushed desktop config (worker/src/aws-ice.ts sends it only to a host that advertises it).

  * every config without the key is accepted exactly as before, and its desktop keeps the tool off;
  * the key is strict: one finite origin list, https DNS names or this desktop's own non-reserved
    http://127.0.0.1:<port>, anything else refuses the whole push;
  * an optional `sessions: true` adds the session verbs (EZIL_CODE_BROWSER_SESSIONS); without it the
    tool is open-url only;
  * it turns the tool on only for a computer's own staged desktop on the staging app, never a
    pool's warm desktop, a shell, another app or a spec without the key, and never opens the
    generic AWS browser control.
The agent and edge side of the handshake is test_code_browser_handshake.
Run: python3 -m unittest -v test_code_browser   (from infra/host-agent/test)."""
import json
import os
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
sys.path.insert(0, HERE)
from ezil_host import desktop  # noqa: E402
from test_edge import LEASE  # noqa: E402
from test_ice import NEKO, relay_config, scratch, spec_env  # noqa: E402

STAGE_ENROLL = "https://os-staging.ezil.work/api/internal/computers/enroll"
STAGE = "https://universe-staging.ezil.work"
AI = {"baseUrl": "https://aws-8443-guac-abcdef0123456789-fedcba9876543210-aws.ezil.work/ai/v1", "proxyToken": "cd" * 32}
CODE = {"origins": [STAGE, "https://docs.example.com", "http://127.0.0.1:5173"]}


class ConfigShape(unittest.TestCase):
    def setUp(self):
        self.now = int(time.time() * 1000)

    def test_configs_without_the_key_are_accepted_exactly_as_before(self):
        for over in ({}, {"ai": AI}, {"ai": {**AI, "editorToken": "e1" * 32, "profileEditorToken": "f2" * 32}}):
            with self.subTest(keys=sorted(over)):
                c = desktop.validate_desktop_config(relay_config(self.now, **over), self.now)
                self.assertEqual(set(c), {"v", "expiresAt", "frontend", "backend", "neko", *over})
                self.assertNotIn("codeBrowser", c)
                self.assertEqual(c["neko"], NEKO)
                if "ai" in over:
                    self.assertEqual(c["ai"], over["ai"])

    def test_the_key_is_normalized_with_the_staging_origin_first(self):
        for code, origins in ((CODE, CODE["origins"]),
                              ({"origins": ["https://docs.example.com"]}, [STAGE, "https://docs.example.com"]),
                              ({"origins": ["http://127.0.0.1:5173", STAGE]}, [STAGE, "http://127.0.0.1:5173"])):
            with self.subTest(code=code):
                for over in ({}, {"ai": AI}):
                    c = desktop.validate_desktop_config(relay_config(self.now, codeBrowser=code, **over), self.now)
                    self.assertEqual(c["codeBrowser"], {"origins": origins})
                    self.assertEqual(desktop.validate_desktop_config(c, self.now), c, "a stored config re-reads the same")
        c = desktop.validate_desktop_config(relay_config(self.now, codeBrowser={**CODE, "sessions": True}), self.now)
        self.assertEqual(c["codeBrowser"], {"origins": CODE["origins"], "sessions": True})
        self.assertEqual(desktop.validate_desktop_config(c, self.now), c)

    def test_any_bad_shape_refuses_the_whole_push(self):
        many = ["https://h%d.example.com" % i for i in range(20)]
        for code in (None, True, "on", [], {}, {"origins": []}, {"origins": "https://docs.example.com"},
                     {"origins": [STAGE], "enabled": True}, {"code": True, "origins": [STAGE]},
                     {"origins": [STAGE, STAGE]}, {"origins": many}, {"origins": many[:19] + [None]},
                     {"origins": ["https://h%d.example.com" % i for i in range(21)]},
                     {**CODE, "sessions": False}, {**CODE, "sessions": "on"}, {**CODE, "sessions": 1},
                     {**CODE, "sessions": None}, {**CODE, "sessions": {}}, {"sessions": True},
                     {**CODE, "sessions": True, "control": True}):
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, "^ice_config_invalid$"):
                desktop.validate_desktop_config(relay_config(self.now, codeBrowser=code), self.now)
        with self.assertRaisesRegex(ValueError, "^ice_config_invalid$"):
            desktop.validate_desktop_config({**relay_config(self.now), "browser": CODE}, self.now)
        # The joined list stays within 2,048 characters (the sidecar's URL limit, and room in the push).
        long = ["https://%02d%s.%s.example.com" % (i, "a" * 58, "b" * 63) for i in range(14)]
        self.assertLessEqual(len(",".join([STAGE] + long[:13])), desktop.CODE_BROWSER_MAX_ORIGINS_CHARS)
        desktop.validate_desktop_config(relay_config(self.now, codeBrowser={"origins": long[:13]}), self.now)
        with self.assertRaisesRegex(ValueError, "^ice_config_invalid$"):
            desktop.validate_desktop_config(relay_config(self.now, codeBrowser={"origins": long}), self.now)
        # 19 others plus the staging origin is exactly the sidecar's limit of 20.
        c = desktop.validate_desktop_config(relay_config(self.now, codeBrowser={"origins": many[:19]}), self.now)
        self.assertEqual(len(c["codeBrowser"]["origins"]), desktop.CODE_BROWSER_MAX_ORIGINS)

    def test_only_https_dns_names_and_this_desktops_unreserved_loopback_ports(self):
        refused = ["http://docs.example.com", "https://docs.example.com/", "https://docs.example.com/x",
                   "https://docs.example.com:8443", "https://Docs.example.com", "https://user@docs.example.com",
                   "https://localhost", "https://app.localhost", "https://intranet", "https://1.2.3.4",
                   "https://0x7f.1", "https://docs.example.123", "https://-x.example.com", "https://x-.example.com",
                   "https://docs..example.com", "https://docs.example.com.", "https://[::1]",
                   "http://127.0.0.1", "http://127.0.0.1:80", "http://127.0.0.1:1023", "http://127.0.0.1:05173",
                   "http://127.0.0.1:65536", "http://127.0.0.1:5173/", "http://127.0.0.2:5173", "http://localhost:5173",
                   "https://127.0.0.1:5173", "ws://127.0.0.1:5173", "file:///etc/passwd", " https://docs.example.com",
                   "https://docs.example.com\n", "", 7, None,
                   "https://example.0xff", "https://a.0x1", "https://1.2.3.0x4", "https://a.0x", "https://xn--a.example",
                   "https://docs.xn--p1ai", "https://" + ".".join(c * 60 for c in "abcde") + ".com"]
        refused += ["http://127.0.0.1:%d" % p for p in sorted(desktop.CODE_BROWSER_RESERVED_PORTS)]
        for origin in refused:
            with self.subTest(origin=origin):
                self.assertFalse(desktop.code_browser_origin(origin))
                with self.assertRaisesRegex(ValueError, "^ice_config_invalid$"):
                    desktop.validate_desktop_config(relay_config(self.now, codeBrowser={"origins": [origin]}), self.now)
        for origin in (STAGE, "https://docs.example.com", "https://a-b.c-d.example.co.uk", "https://example.0xg",
                       "https://0x1.example.com", "https://x.123a", "https://ab.xn-a.example",
                       "http://127.0.0.1:1024", "http://127.0.0.1:5173", "http://127.0.0.1:65535"):
            with self.subTest(origin=origin):
                self.assertTrue(desktop.code_browser_origin(origin))


class BrowserEnvSwitch(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        self.code = desktop.code_browser_config(CODE)

    def test_staged_staging_desktop_with_the_key_turns_only_the_code_tool_on(self):
        env = desktop.browser_env(self.cfg, code_browser=self.code)
        self.assertEqual(env["EZIL_CODE_BROWSER_MCP"], "on")
        self.assertEqual(env["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], ",".join(CODE["origins"]))
        self.assertEqual(env["EZIL_WORKER_BROWSER_CONTROL"], "", "generic AWS control stays closed")
        self.assertEqual(env["EZIL_WORKER_BROWSER_MCP_TOKEN"], desktop.read_browser_capability(self.cfg))
        self.assertNotIn("EZIL_CODE_BROWSER_MCP_TOKEN", env, "the Code capability is minted inside the desktop")

    def test_open_only_unless_the_key_carries_sessions(self):
        self.assertEqual(desktop.browser_env(self.cfg, code_browser=self.code)["EZIL_CODE_BROWSER_SESSIONS"], "")
        env = desktop.browser_env(self.cfg, code_browser=desktop.code_browser_config({**CODE, "sessions": True}))
        self.assertEqual((env["EZIL_CODE_BROWSER_MCP"], env["EZIL_CODE_BROWSER_SESSIONS"]), ("on", "on"))
        self.assertEqual(env["EZIL_WORKER_BROWSER_CONTROL"], "", "session verbs are not the generic AWS control")

    def test_without_the_key_the_env_is_unchanged_and_the_tool_off(self):
        env = desktop.browser_env(self.cfg)
        self.assertEqual((env["EZIL_CODE_BROWSER_MCP"], env["EZIL_CODE_BROWSER_SESSIONS"]), ("", ""))
        self.assertEqual(env["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], STAGE)
        self.assertEqual(env["EZIL_WORKER_BROWSER_CONTROL"], "")

    def test_off_staging_or_unstaged_the_key_changes_nothing(self):
        for kwargs, enroll in (({"staged": False}, STAGE_ENROLL), ({}, "https://os.ezil.work/api/compute/aws/enroll"),
                               ({"app_origin": "https://os.ezil.work"}, STAGE_ENROLL), ({}, None)):
            with self.subTest(kwargs=kwargs, enroll=enroll):
                self.cfg.update(enrollUrl=enroll)
                self.assertEqual(desktop.browser_env(self.cfg, code_browser=self.code, **kwargs), desktop.BROWSER_ENV_OFF)
                sessions = desktop.code_browser_config({**CODE, "sessions": True})
                self.assertEqual(desktop.browser_env(self.cfg, code_browser=sessions, **kwargs), desktop.BROWSER_ENV_OFF)
                self.assertIsNone(desktop.read_browser_capability(self.cfg))


class SpecWiring(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.cfg.update(enrollUrl=STAGE_ENROLL)
        self.now = int(time.time() * 1000)

    def build(self, lease, mode="desktop", **over):
        config = desktop.validate_desktop_config(relay_config(self.now, **over), self.now)
        desktop.build_spec(self.cfg, lease, mode, desktop_config=config)
        return spec_env(self.cfg)

    def test_a_computers_desktop_with_the_key_runs_the_code_tool(self):
        env, keys = self.build(dict(LEASE), codeBrowser=CODE, ai=AI)
        self.assertEqual(env["EZIL_CODE_BROWSER_MCP"], "on")
        self.assertEqual(env["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], ",".join(CODE["origins"]))
        self.assertEqual(env["EZIL_WORKER_BROWSER_CONTROL"], "")
        for k in desktop.BROWSER_ENV_OFF:
            self.assertEqual(keys.count(k), 1, k)
        self.assertTrue(desktop.ai_configured(self.cfg, "codeBrowser"))
        self.assertTrue(desktop.ai_configured(self.cfg))
        self.assertEqual(env["EZIL_CODE_BROWSER_SESSIONS"], "")
        self.assertFalse(desktop.ai_configured(self.cfg, "codeBrowserSessions"))
        env, keys = self.build(dict(LEASE), codeBrowser={**CODE, "sessions": True})
        self.assertEqual((env["EZIL_CODE_BROWSER_MCP"], env["EZIL_CODE_BROWSER_SESSIONS"]), ("on", "on"))
        self.assertEqual(keys.count("EZIL_CODE_BROWSER_SESSIONS"), 1)
        self.assertTrue(desktop.ai_configured(self.cfg, "codeBrowserSessions"))

    def test_old_config_warm_shell_and_local_specs_keep_it_off(self):
        cases = ((dict(LEASE), "desktop", {}), (dict(LEASE), "desktop", {"ai": AI}),
                 ({"generation": 1, "leaseEpoch": 0}, "desktop", {"codeBrowser": {**CODE, "sessions": True}}),
                 (dict(LEASE), "shell", {"codeBrowser": {**CODE, "sessions": True}}))
        for lease, mode, over in cases:
            with self.subTest(mode=mode, lease=lease, keys=sorted(over)):
                env, keys = self.build(lease, mode, **over)
                self.assertEqual((env["EZIL_CODE_BROWSER_MCP"], env["EZIL_CODE_BROWSER_SESSIONS"]), ("", ""))
                self.assertEqual(keys.count("EZIL_CODE_BROWSER_MCP"), 1)
                self.assertFalse(desktop.ai_configured(self.cfg, "codeBrowser"))
        desktop.build_spec(self.cfg, dict(LEASE), "desktop")                        # local mode: no pushed config
        env, _ = spec_env(self.cfg)
        self.assertEqual(env["EZIL_CODE_BROWSER_MCP"], "")

    def test_the_image_cannot_turn_it_on(self):
        with open(self.cfg.imageConfigFile, "w") as f:
            json.dump({"Env": ["EZIL_CODE_BROWSER_MCP=on", "EZIL_WORKER_BROWSER_CONTROL=on", "EZIL_CODE_BROWSER_SESSIONS=on",
                               "EZIL_BROWSER_TEST_ALLOWED_ORIGINS=https://evil.example"]}, f)
        env, keys = self.build(dict(LEASE))
        self.assertEqual((env["EZIL_CODE_BROWSER_MCP"], env["EZIL_WORKER_BROWSER_CONTROL"]), ("", ""))
        self.assertEqual(env["EZIL_CODE_BROWSER_SESSIONS"], "")
        self.assertEqual(env["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], STAGE)
        self.assertEqual(keys.count("EZIL_CODE_BROWSER_MCP"), 1)

    def test_the_image_cannot_turn_it_on_beside_a_key_on_a_spec_that_may_not_run_it(self):
        with open(self.cfg.imageConfigFile, "w") as f:
            json.dump({"Env": ["EZIL_CODE_BROWSER_MCP=on", "EZIL_CODE_BROWSER_SESSIONS=on", "EZIL_WORKER_BROWSER_CONTROL=on"]}, f)
        for lease, mode in (({"generation": 1, "leaseEpoch": 0}, "desktop"), (dict(LEASE), "shell")):
            with self.subTest(lease=lease, mode=mode):
                env, _ = self.build(lease, mode, codeBrowser={**CODE, "sessions": True})
                self.assertEqual((env["EZIL_CODE_BROWSER_MCP"], env["EZIL_CODE_BROWSER_SESSIONS"],
                                  env["EZIL_WORKER_BROWSER_CONTROL"]), ("", "", ""))

    def test_a_production_app_host_ignores_the_key(self):
        self.cfg.update(enrollUrl="https://os.ezil.work/api/compute/aws/enroll")
        env, _ = self.build(dict(LEASE), codeBrowser=CODE)
        self.assertEqual(env["EZIL_CODE_BROWSER_MCP"], "")
        self.assertEqual(env["EZIL_BROWSER_TEST_ALLOWED_ORIGINS"], "")
        self.assertFalse(desktop.ai_configured(self.cfg, "codeBrowser"))


if __name__ == "__main__":
    unittest.main()
