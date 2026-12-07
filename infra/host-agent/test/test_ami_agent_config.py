#!/usr/bin/env python3
"""The AMI's baked agent.json (ami/build-host-ami.sh), rendered by the script's own jq line, read by
the real config loader and the panel step. No root, AWS or network:
  * only the exact staging enroll URL opts the host into the managed Claude Code panel, with
    claudePanel {} (panel_service.DEFAULTS); every other URL, including near-misses of the
    staging one, renders byte for byte what the script rendered before the opt-in;
  * the opt-in carries no tool permission: claudePanel is empty, settings take only the five
    numeric keys, and the launch argv pins --permission-mode default whatever the config says;
  * on a staging-rendered config the three local readiness checks hold: settings valid, the
    panel step runs (it is not the "not opted in" no-op, and the target pulls the unit in), and
    the official CLI counts as published only once the root 0755 copy is in the store.
Run: python3 -m unittest -v test_ami_agent_config   (from infra/host-agent/test)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
HA = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(HA, "lib"))
from ezil_host import codex_service, config, panel_launch, panel_runtime, panel_service, vendor_cli  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

STAGING = "https://os-staging.ezil.work/api/compute/aws/enroll"
OFF = ("https://os-prod.ezil.work/api/compute/aws/enroll",
       "https://os.ezil.work/api/compute/aws/enroll",
       "https://db-preview.ezil.work/api/compute/aws/enroll",
       STAGING + "/", STAGING + "?x=1", STAGING + " ", "https://OS-STAGING.ezil.work/api/compute/aws/enroll",
       "http://os-staging.ezil.work/api/compute/aws/enroll",
       "https://os-staging.ezil.work.example.com/api/compute/aws/enroll",
       "https://os-staging.ezil.work/api/compute/aws/enroll2")
# The script's line before the opt-in (blob 622d6aed): the bytes every non-staging AMI keeps.
BEFORE = """jq -n --arg u "$ENROLL_URL" '{enrollUrl: $u, networkMode: "veth-nat", iceMode: "relay"}' > /etc/ezil-host/agent.json"""
COMPUTER = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
LEASE = {"computerId": COMPUTER, "generation": 3, "leaseEpoch": 7}


def read(*parts):
    with open(os.path.join(HA, *parts), encoding="utf-8") as f:
        return f.read()


def script_line():
    lines = [line for line in read("ami", "build-host-ami.sh").splitlines()
             if line.startswith('jq -n --arg u "$ENROLL_URL" ')]
    assert len(lines) == 1, lines
    assert lines[0].endswith(" > /etc/ezil-host/agent.json"), lines[0]
    return lines[0]


def render(line, url):
    """The line's output bytes for ENROLL_URL=url, written where the line says, under a scratch root."""
    d = tempfile.mkdtemp(prefix="ezil-ami-config-")
    try:
        out = os.path.join(d, "agent.json")
        subprocess.run(["bash", "-c", "set -euo pipefail; " + line.replace("/etc/ezil-host/agent.json", '"$OUT"')],
                       env={"PATH": os.environ["PATH"], "ENROLL_URL": url, "OUT": out},
                       check=True, stdin=subprocess.DEVNULL, capture_output=True)
        with open(out, "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(d, True)


class Rendered(unittest.TestCase):
    def test_only_the_exact_staging_url_opts_in(self):
        doc = json.loads(render(script_line(), STAGING))
        self.assertEqual(doc, {"enrollUrl": STAGING, "networkMode": "veth-nat", "iceMode": "relay", "claudePanel": {},
                               "codexPanel": {"gatewayOrigin": "https://ai-staging.ezil.work"}})

    def test_the_codex_opt_in_is_valid_and_off_elsewhere(self):
        doc = json.loads(render(script_line(), STAGING))
        conf = codex_service.settings_from_cfg(config.Config(doc))
        self.assertEqual((conf["forwarderPort"], conf["gatewayOrigin"]), (8788, "https://ai-staging.ezil.work"))
        self.assertNotIn("grantFixtureDir", conf, "staging AMIs use the app renewal, not the fixture exchange")
        for url in OFF:
            with self.subTest(url=url):
                self.assertIsNone(codex_service.settings_from_cfg(config.Config(json.loads(render(script_line(), url)))))

    def test_every_other_url_renders_the_previous_bytes(self):
        line = script_line()
        for url in OFF:
            with self.subTest(url=url):
                got = render(line, url)
                self.assertEqual(got, render(BEFORE, url))
                self.assertNotIn("claudePanel", json.loads(got))
                self.assertIsNone(panel_service.settings(config.Config(json.loads(got))))

    def test_the_opt_in_grants_no_tool_permission(self):
        self.assertEqual(json.loads(render(script_line(), STAGING))["claudePanel"], {})
        self.assertEqual(set(panel_service.DEFAULTS), {"forwarderPort", "maxTokens", "memoryMiB", "pidsLimit",
                                                       "intervalSeconds"})
        for key in ("permissionMode", "allowedTools", "dangerouslySkipPermissions", "settings", "mcpConfig"):
            with self.subTest(key=key), self.assertRaises(Refused):
                panel_service.settings(config.Config({"claudePanel": {key: 1}}))
        self.assertEqual(panel_launch._FIXED["--permission-mode"], "default")


class Readiness(unittest.TestCase):
    """The three local booleans on a host baked from the staging line."""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ezil-ami-ready-")
        self.addCleanup(shutil.rmtree, self.d, True)
        doc = json.loads(render(script_line(), STAGING))
        doc["stateDir"] = os.path.join(self.d, "state")
        path = os.path.join(self.d, "agent.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        self.cfg = config.load(path)

    def test_settings_valid(self):
        self.assertEqual(panel_service.settings(self.cfg), panel_service.DEFAULTS)

    def test_panel_step_runs_and_the_target_pulls_it_in(self):
        class Ran(Exception):
            pass
        stop = threading.Event()
        stop.set()
        with mock.patch.object(panel_runtime, "netns_up", side_effect=Ran):
            with self.assertRaises(Ran):
                panel_service.serve(self.cfg, LEASE, stop)
            off = config.Config(dict(self.cfg))
            del off["claudePanel"]
            self.assertIn("not opted in", panel_service.serve(off, LEASE, stop))
        self.assertRegex(read("systemd", "ezil-host.target"), r"(?m)^Wants=.*\bezil-panel\.service\b")
        unit = read("systemd", "ezil-panel.service")
        self.assertIn("ExecStart=/opt/ezil-host/bin/ezil-host-agent panel\n", unit)
        self.assertIn("Environment=EZIL_HOST_CONFIG=/etc/ezil-host/agent.json\n", unit)

    def test_codex_panel_step_runs_and_the_target_pulls_it_in(self):
        class Ran(Exception):
            pass
        stop = threading.Event()
        stop.set()
        from ezil_host import edge
        with mock.patch.object(panel_runtime, "netns_up", side_effect=Ran), \
                mock.patch.object(edge, "load_key", return_value=b"k" * 32):
            with self.assertRaises(Ran):
                codex_service.serve(self.cfg, LEASE, stop, boot_id="5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9")
        off = config.Config(dict(self.cfg))
        del off["codexPanel"]
        self.assertIn("not opted in", codex_service.serve(off, LEASE, stop))
        self.assertRegex(read("systemd", "ezil-host.target"), r"(?m)^Wants=.*\bezil-codex-panel\.service\b")
        unit = read("systemd", "ezil-codex-panel.service")
        self.assertIn("ExecStart=/opt/ezil-host/bin/ezil-host-agent codex-panel\n", unit)
        self.assertIn("Environment=EZIL_HOST_CONFIG=/etc/ezil-host/agent.json\n", unit)

    def test_cli_published_only_with_the_root_0755_copy(self):
        self.assertFalse(panel_service.cli_published(self.cfg, LEASE))
        store = vendor_cli.store_dir(self.cfg, COMPUTER, LEASE["generation"])
        os.makedirs(store)
        path = os.path.join(store, vendor_cli.MEMBER)
        with open(path, "wb") as f:
            f.write(b"\x7fELF")
        os.chmod(path, 0o755)
        self.assertTrue(panel_service.cli_published(self.cfg, LEASE))


if __name__ == "__main__":
    unittest.main()
