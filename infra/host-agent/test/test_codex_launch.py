#!/usr/bin/env python3
"""Unprivileged tests for launching the managed Codex panel over the panel channel (codex_launch.py with
panel_channel and panel_runtime), contract §3:
  * only the extension's exact measured argv is accepted; anything else is ERROR `refused`, nothing is consumed
    and nothing runs; the argv that runs is the host's own verified binary plus that argv;
  * the env is exactly {CODEX_HOME, EZIL_CODEX_LAUNCH_KEY, HOME, PATH (verified tree first), RUST_LOG=warn,
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_vscode}; nothing from the guest;
  * each OPEN consumes one ci1 launch (real IntentGate on the real store); no intent, a pi1 intent, another
    operation or a used-up intent is ERROR not_authorized;
  * the runtime: the verified tree read-only at /run/ezil-codex/bin, the managed home, the workspace, its OWN
    netns, container prefix, bundle dir and cgroup tag, so Claude's reaper or netns teardown never touches Codex
    (and the reverse); the socket and the desktop bind are the codex-panel ones (parity with the wrapper).
Run: python3 -m unittest -v test_codex_launch   (from infra/host-agent/test)."""
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import (codex_guest, codex_home, codex_intent, codex_launch as cl, config, desktop,  # noqa: E402
                       panel_channel as pc, panel_intent, panel_launch, panel_runtime, vendor_codex)
from ezil_host.fsops import Refused  # noqa: E402
import test_panel_channel as tpc  # noqa: E402
import test_panel_runtime as tpr  # noqa: E402

KEY = bytes(range(32))
A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
BOOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9"
OP1, OP2 = "11111111-2222-4333-8444-555555555555", "22222222-3333-4444-8555-666666666666"
NOW = 1_800_000_000_000
SOL = "gpt-6.1-sol"
ARGV = list(cl.ARGV)


def session(**kw):
    return cl.CodexSession(computerId=A, generation=2, bootId=BOOT, models=(SOL,), **kw)


class Build(unittest.TestCase):
    def test_exactly_the_measured_argv_runs_the_verified_binary(self):
        self.assertEqual(ARGV, ["-c", "features.code_mode_host=true", "-c", "features.windows_sandbox_service=true",
                                "app-server", "--analytics-default-enabled"])
        argv, env = cl.build_command(ARGV, session())
        self.assertEqual(argv, ["/run/ezil-codex/bin/codex.vendor", *ARGV])
        self.assertEqual(env, {"HOME": "/run/ezil-codex/home", "PATH": "/run/ezil-codex/bin:/usr/local/bin:/usr/bin:/bin",
                               "RUST_LOG": "warn", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE": "codex_vscode"})

    def test_anything_else_is_refused(self):
        for argv in ([], ARGV[:-1], ARGV + ["--x"], ARGV[2:] + ARGV[:2], ["app-server"], ["app-server", "proxy"],
                     ["-c", "model_provider=\"openai\"", *ARGV], ["-c", "features.code_mode_host=false", *ARGV[2:]],
                     ARGV[:4] + ["app-server", "--listen", "ws://0.0.0.0:1"], ["exec", "hi"], ["login"], [*ARGV, ""],
                     ["--dangerously-bypass-approvals-and-sandbox", *ARGV], "app-server", None, [1]):
            with self.assertRaises(Refused, msg=argv) as e:
                cl.build_command(argv, session())
            self.assertEqual(e.exception.code, "codex_launch_refused")

    def test_the_env_is_exactly_the_contract_keys(self):
        _, env = cl.build_command(ARGV, session())
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        home_env = codex_home.render(os.path.join(tmp, "h"), port=8788, models=[SOL], runtime_home=cl.RUNTIME_HOME)
        full = cl.launch_env(env, home_env)
        self.assertEqual(set(full), set(cl.ENV_KEYS))
        self.assertEqual(full["CODEX_HOME"], cl.RUNTIME_HOME)
        self.assertTrue(full["EZIL_CODEX_LAUNCH_KEY"].startswith(codex_home.PLACEHOLDER_PREFIX))
        for bad in ({**home_env, "OPENAI_API_KEY": "x"}, {"CODEX_HOME": "/x"}, {**home_env, "HOME": "/x"}):
            with self.assertRaises(Refused):
                cl.launch_env(env, bad)
        with self.assertRaises(Refused):
            cl.launch_env({**env, "LD_PRELOAD": "/x"}, home_env)

    def test_a_session_never_carries_claude_models(self):
        for models in (("claude-opus-5-5",), (), (SOL, SOL), ("Bad",)):
            with self.assertRaises(Refused):
                cl.CodexSession(computerId=A, generation=2, bootId=BOOT, models=models)


class Channel(unittest.TestCase):
    """The real PanelServer with PROTOCOL and a real ci1 IntentGate over the real store."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezil-codex-launch-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.run_dir = os.path.join(self.tmp, "run")
        os.mkdir(self.run_dir, 0o700)
        self.state = os.path.join(self.tmp, "state")
        self.binding = {"computerId": A, "generation": 2, "leaseEpoch": 5, "bootId": BOOT}
        self.gate = codex_intent.gate(codex_intent.stored_source(self.run_dir), lambda: KEY, self.binding,
                                      lambda: NOW, self.state)
        self.calls, self.children = [], []
        self.path = os.path.join(pc.socket_dir_for(self.run_dir, A, 2, BOOT, pc.CODEX_AREA), pc.SOCKET_NAME)
        self.server = pc.PanelServer(self.path, session(), tpc.own_namespaces, self.launcher, intent_gate=self.gate,
                                     operation_id=OP1, boot_id=lambda: BOOT, protocol=cl.PROTOCOL).start()
        self.addCleanup(self.cleanup)

    def cleanup(self):
        self.server.close()
        for p in self.children:
            if p.poll() is None:
                p.kill()
                p.wait()

    def launcher(self, argv, env, sess, cwd):
        self.calls.append((argv, env, sess, cwd))
        p = subprocess.Popen([sys.executable, "-c", tpc.CHILD, "echo"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"})
        self.children.append(p)
        return p

    def deliver(self, op=OP1, max_launches=2, models=(SOL,)):
        intent = {"v": 1, "operationId": op, "ownerUserId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", **self.binding,
                  "models": list(models), "maxLaunches": max_launches, "notBefore": NOW - 1000, "notAfter": NOW + 600_000}
        body = json.dumps({"v": 1, "intent": intent, "mac": codex_intent.sign(KEY, intent)}).encode()
        codex_intent.deliver(self.run_dir, KEY, self.binding, body, NOW)

    def open(self, argv, cwd="/workspace/app"):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(15)
        s.connect(self.path)
        tpc.send(s, pc.OPEN, tpc.open_frame(argv, cwd=cwd))
        tpc.send(s, pc.STDIN, b"{\"jsonrpc\":\"2.0\"}")
        tpc.send(s, pc.STDIN_EOF)
        fs = tpc.frames(s)
        s.close()
        return fs

    def used(self):
        try:
            with open(os.path.join(self.state, "codex-launches.json")) as f:
                return json.load(f)[OP1]["used"]
        except FileNotFoundError:
            return 0

    def test_an_open_with_the_exact_argv_consumes_one_launch_and_runs_the_host_command(self):
        self.deliver()
        fs = self.open(ARGV)
        self.assertEqual(tpc.error_of(fs), None)
        self.assertEqual(tpc.exit_of(fs), 3)
        self.assertEqual(tpc.stream(fs, pc.STDOUT), b"{\"JSONRPC\":\"2.0\"}")
        argv, env, sess, cwd = self.calls[0]
        self.assertEqual(argv, [cl.RUNTIME_CLI, *ARGV])
        self.assertEqual(env, cl.base_env(sess))
        self.assertEqual(cwd, "/workspace/app")
        self.assertEqual(self.used(), 1)

    def test_another_argv_is_refused_before_anything_is_consumed(self):
        self.deliver()
        fs = self.open(["app-server", "--listen", "ws://0.0.0.0:4000"])
        self.assertEqual(tpc.error_of(fs), "refused")
        self.assertEqual((self.calls, self.used()), ([], 0))

    def test_no_intent_a_used_up_one_or_another_operation_is_not_authorized(self):
        self.assertEqual(tpc.error_of(self.open(ARGV)), "not_authorized")
        self.deliver(max_launches=1)
        self.assertIsNone(tpc.error_of(self.open(ARGV)))
        self.assertEqual(tpc.error_of(self.open(ARGV)), "not_authorized")
        self.deliver(op=OP2)
        self.assertEqual(tpc.error_of(self.open(ARGV)), "not_authorized", "the server is bound to OP1 until rebind")
        self.server.rebind(OP2)
        self.assertIsNone(tpc.error_of(self.open(ARGV)))
        self.assertEqual(len(self.calls), 2)

    def test_an_intent_for_other_models_is_not_authorized(self):
        self.deliver(models=(SOL, "gpt-6-astra"))
        self.assertEqual(tpc.error_of(self.open(ARGV)), "not_authorized")
        self.assertEqual(self.calls, [])

    def test_a_pi1_intent_never_authorizes_a_codex_launch(self):
        pi1 = {"v": 1, "operationId": OP1, "ownerUserId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", **self.binding,
               "models": {"foreground": "claude-opus-5-5", "small": "claude-haiku-5-5"}, "maxLaunches": 2,
               "notBefore": NOW - 1000, "notAfter": NOW + 600_000}
        gate = codex_intent.gate(lambda: (pi1, panel_intent.sign(KEY, pi1)), lambda: KEY, self.binding, lambda: NOW,
                                 self.state)
        self.server.intent_gate = gate
        self.assertEqual(tpc.error_of(self.open(ARGV)), "not_authorized")
        self.assertEqual(self.calls, [])

    def test_the_server_refuses_a_claude_session_under_the_codex_protocol_and_the_reverse(self):
        with self.assertRaises(Refused):
            pc.PanelServer(self.path + "x", tpc.session(), tpc.own_namespaces, self.launcher, intent_gate=self.gate,
                           operation_id=OP1, protocol=cl.PROTOCOL)
        with self.assertRaises(Refused):
            pc.PanelServer(self.path + "x", session(), tpc.own_namespaces, self.launcher, intent_gate=self.gate,
                           operation_id=OP1)


class Runtime(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = tpr.scratch(self)
        self.root = tpr.lower(self.d)
        self.argv, env = cl.build_command(ARGV, session())
        self.env = {**env, "CODEX_HOME": cl.RUNTIME_HOME, "EZIL_CODEX_LAUNCH_KEY": "ezil-codex-placeholder.x"}
        self.lease = {"generation": 2, "leaseEpoch": 5, "computerId": A}

    def spec(self, **kw):
        return panel_runtime.build_spec(self.cfg, self.lease, self.argv, self.env, root=self.root,
                                        netns_path=panel_runtime.netns_path(cl.RUNTIME_NETNS), launch_id="abcdef012345",
                                        profile=cl.RUNTIME, **kw)

    def test_the_verified_tree_home_and_workspace_are_the_only_binds(self):
        s = self.spec()
        m = {x["destination"]: x for x in s["mounts"]}
        self.assertEqual(m[cl.RUNTIME_BIN]["source"], vendor_codex.store_dir(self.cfg, A, 2))
        self.assertEqual(m[cl.RUNTIME_BIN]["options"], ["bind", "ro", "nosuid", "nodev"])
        self.assertEqual(m[cl.RUNTIME_HOME]["source"], cl.home_dir(self.cfg, A, 2))
        self.assertEqual(m["/workspace"]["source"], f"{self.cfg.dataMount}/workspace")
        self.assertEqual(sorted(m), sorted(["/proc", "/dev", "/tmp", "/run", "/workspace", cl.RUNTIME_BIN,
                                            cl.RUNTIME_HOME, "/etc/hosts", "/etc/hostname"]))
        for dst in (cl.RUNTIME_BIN, cl.RUNTIME_HOME):
            self.assertTrue(dst.startswith("/run/"), "created on the /run tmpfs, never in the lower")
        self.assertFalse(any(x["source"].startswith(os.path.join(self.cfg.dataMount, "profiles")) for x in s["mounts"]))
        self.assertEqual(s["process"]["args"], [cl.RUNTIME_CLI, *ARGV])
        self.assertEqual(sorted(e.split("=", 1)[0] for e in s["process"]["env"]), sorted(cl.ENV_KEYS))
        self.assertEqual(s["root"], {"path": self.root, "readonly": True})

    def test_its_own_netns_and_cgroup_never_claudes(self):
        s = self.spec()
        ns = {n["type"]: n for n in s["linux"]["namespaces"]}
        self.assertEqual(ns["network"]["path"], "/var/run/netns/ezil-codex-panel")
        self.assertNotEqual(cl.RUNTIME_NETNS, panel_runtime.PANEL_NETNS)
        self.assertTrue(s["linux"]["cgroupsPath"].endswith("-codex-abcdef012345"))

    def test_a_claude_argv_is_refused_under_the_codex_profile(self):
        claude_argv, claude_env = panel_launch.build_command(tpr.AUTH, tpr.session())
        with self.assertRaises(Refused):
            panel_runtime.build_spec(self.cfg, self.lease, claude_argv, claude_env, root=self.root, netns_path="/n",
                                     launch_id="x", profile=cl.RUNTIME)

    def test_launches_and_the_reaper_are_disjoint_from_claudes(self):
        self.cfg["runcBin"] = "/usr/sbin/runc-fixture"
        calls = []
        popens = []

        def popen(argv, **kw):
            fp = tpr.FakePopen(argv, **kw)
            popens.append(fp)
            return fp
        with mock.patch.object(desktop, "runc", side_effect=lambda cfg, *a, **kw: calls.append(a)):
            launch = panel_runtime.launcher(self.cfg, self.lease, root=self.root, netns="/var/run/netns/ezil-codex-panel",
                                            popen=popen, profile=cl.RUNTIME)
            p = launch(self.argv, self.env, session(), "/workspace")
            self.assertRegex(p.container_id, r"^ezil-codex-[0-9a-f]{12}$")
            bundle = popens[0].argv[popens[0].argv.index("--bundle") + 1]
            self.assertEqual(os.path.dirname(bundle), os.path.join(self.cfg.runDir, "codex-runtime"))
            self.assertTrue(os.path.isdir(cl.home_dir(self.cfg, A, 2)))
            with self.assertRaises(Refused):
                launch(*panel_launch.build_command(tpr.AUTH, tpr.session()), tpr.session())
        listing = json.dumps([{"id": "ezil-panel-aaaaaaaaaaaa"}, {"id": "ezil-codex-bbbbbbbbbbbb"}, {"id": "ezil-desktop"}])
        os.makedirs(os.path.join(self.cfg.runDir, "panel-runtime", "cccccccccccc"))

        def runc(cfg, *a, **kw):
            calls.append(a)
            return subprocess.CompletedProcess(a, 0, stdout=listing)
        calls.clear()
        self.assertEqual(panel_runtime.reap_stale(self.cfg, runc=runc, profile=cl.RUNTIME), ["ezil-codex-bbbbbbbbbbbb"])
        self.assertTrue(os.path.isdir(os.path.join(self.cfg.runDir, "panel-runtime", "cccccccccccc")),
                        "Claude's bundles are not Codex's to reap")
        self.assertFalse(os.path.exists(bundle))
        self.assertEqual(panel_runtime.reap_stale(self.cfg, runc=runc), ["ezil-panel-aaaaaaaaaaaa"])


class SocketAndBind(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = tpr.scratch(self)

    def mounts(self, lease):
        with mock.patch.object(desktop, "_boot_id", return_value=BOOT):
            desktop.build_spec(self.cfg, lease, "desktop")
        with open(os.path.join(self.cfg.runDir, "bundle", "config.json")) as f:
            return {m["destination"]: m for m in json.load(f)["mounts"]}

    def test_parity_of_the_guest_socket_path(self):
        self.assertEqual(desktop.CODEX_PANEL_CONTAINER_DIR, pc.CODEX_CONTAINER_DIR)
        self.assertEqual(f"{pc.CODEX_CONTAINER_DIR}/{pc.SOCKET_NAME}", codex_guest.GUEST_SOCKET)
        self.assertIn(f"\nsocket={codex_guest.GUEST_SOCKET}\n".encode(), codex_guest.WRAPPER)

    def test_the_socket_dir_is_codex_owned_and_fits_sun_path(self):
        claude = pc.socket_dir_for("/run/ezil-host", A, 2, BOOT)
        codex = pc.socket_dir_for("/run/ezil-host", A, 2, BOOT, pc.CODEX_AREA)
        self.assertNotEqual(claude, codex)
        self.assertEqual(os.path.dirname(os.path.dirname(codex)), "/run/ezil-host")
        long = os.path.join(pc.socket_dir_for(config.DEFAULTS["runDir"], A, 2**31 - 1, BOOT, pc.CODEX_AREA),
                            pc.SOCKET_NAME)
        self.assertLessEqual(len(long.encode()), 107, long)
        with self.assertRaises(Refused):
            pc.socket_dir_for("/run/x", A, 2, BOOT, "../etc")

    def test_the_desktop_binds_the_codex_dir_only_when_opted_in(self):
        lease = {"generation": 2, "leaseEpoch": 5, "computerId": A}
        self.assertNotIn(desktop.CODEX_PANEL_CONTAINER_DIR, self.mounts(lease))
        self.cfg["codexPanel"] = {}
        m = self.mounts(lease)
        self.assertNotIn(desktop.PANEL_CONTAINER_DIR, m, "Codex opt-in never binds Claude's directory")
        want = pc.socket_dir_for(self.cfg.runDir, A, 2, BOOT, pc.CODEX_AREA)
        self.assertEqual(m[desktop.CODEX_PANEL_CONTAINER_DIR]["source"], want)
        self.assertEqual(m[desktop.CODEX_PANEL_CONTAINER_DIR]["options"], ["rbind", "ro", "nosuid", "nodev", "noexec"])
        self.assertEqual((stat.S_IMODE(os.stat(want).st_mode), os.listdir(want)), (0o711, []))
        self.assertNotIn(desktop.CODEX_PANEL_CONTAINER_DIR, self.mounts({"generation": 1, "leaseEpoch": 2}))


if __name__ == "__main__":
    unittest.main()
