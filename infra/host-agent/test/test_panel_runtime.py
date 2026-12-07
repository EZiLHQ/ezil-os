#!/usr/bin/env python3
"""Unprivileged unit tests (no root, runc or network) for the managed panel's CLI runtime
(panel_runtime.py) and the desktop's panel socket bind:
  * root is the given lower, read-only; the user's workspace is the only data-volume bind;
    the profiles tree, the desktop's env and the OS proxy token never reach the spec;
  * every non-standard mount destination is under the /run tmpfs (nothing created in the lower);
  * the CLI is the host-verified copy (vendor_cli store), read-only; HOME is a host directory
    that is not the desktop's; the network is the panel's own namespace;
  * the desktop's capabilities, seccomp, AppArmor and noNewPrivileges, with per-launch limits;
  * argv/env are exactly the host-built ones; a cwd outside /workspace runs in /workspace;
  * a lower missing a mount destination is refused;
  * a launch runs `runc run` on a fresh 0700 bundle with a unique id; kill is runc kill KILL,
    and wait deletes the container and the bundle;
  * the desktop binds this boot's socket directory read-only only on opted-in hosts, at the
    path and options panel_channel and panel_service use (parity).
Run: python3 -m unittest -v test_panel_runtime   (from infra/host-agent/test)."""
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import config, desktop, panel_channel, panel_launch, panel_runtime, vendor_cli  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
BOOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9"
LEASE = {"generation": 3, "leaseEpoch": 4, "computerId": A}
PROXY_TOKEN = "7d" * 32


def scratch(test):
    limits = mock.patch.object(desktop, "host_limits", return_value=(200000, 3584 * 1024**2))
    limits.start()
    test.addCleanup(limits.stop)
    d = tempfile.mkdtemp(prefix="ezil-panel-runtime-unit-")
    test.addCleanup(shutil.rmtree, d, True)
    for sub in ("state", "run", "data/profiles/code-server-extensions", "data/workspace", "etc"):
        os.makedirs(os.path.join(d, sub), mode=0o700)
    with open(os.path.join(d, "etc", "image-config.json"), "w") as f:
        json.dump({"Env": ["PATH=/usr/bin:/bin"], "WorkingDir": "/"}, f)
    with open(os.path.join(d, "etc", "seccomp.json"), "w") as f:
        json.dump({"_comment": "x", "defaultAction": "SCMP_ACT_ERRNO", "syscalls": []}, f)
    cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
    cfg.update(stateDir=os.path.join(d, "state"), runDir=os.path.join(d, "run"), dataMount=os.path.join(d, "data"),
               imageConfigFile=os.path.join(d, "etc", "image-config.json"), seccompProfile=os.path.join(d, "etc", "seccomp.json"))
    return d, cfg


def lower(d, missing=()):
    root = os.path.join(d, "lower")
    for rel in ("proc", "dev", "tmp", "workspace", "run", "etc"):
        if rel not in missing:
            os.makedirs(os.path.join(root, rel), exist_ok=True)
    for rel in ("etc/hosts", "etc/hostname"):
        if rel not in missing:
            open(os.path.join(root, rel), "w").close()
    return root


def session():
    return panel_runtime.panel_session(A, 3, BOOT, ("claude-sonnet-5-5", "claude-haiku-5-5"),
                                       "http://127.0.0.1:8787", "claude-sonnet-5-5", "claude-haiku-5-5")


AUTH = ["auth", "status", "--json"]


class Spec(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.root = lower(self.d)
        self.argv, self.env = panel_launch.build_command(AUTH, session())

    def spec(self, **kw):
        return panel_runtime.build_spec(self.cfg, LEASE, self.argv, self.env, root=self.root,
                                        netns_path="/var/run/netns/ezil-panel", launch_id="0123456789ab", **kw)

    def test_root_is_the_lower_read_only_and_only_the_workspace_comes_from_the_data_volume(self):
        s = self.spec()
        self.assertEqual(s["root"], {"path": self.root, "readonly": True})
        binds = [m for m in s["mounts"] if m["type"] == "bind"]
        data = [m for m in binds if m["source"].startswith(self.cfg.dataMount)]
        self.assertEqual([(m["source"], m["destination"]) for m in data],
                         [(f"{self.cfg.dataMount}/workspace", "/workspace")])
        self.assertEqual(data[0]["options"], ["bind", "rw", "nosuid", "nodev"])
        self.assertNotIn("/var/lib/ezil-profiles", [m["destination"] for m in s["mounts"]])

    def test_extra_destinations_live_under_the_run_tmpfs(self):
        s = self.spec()
        standard = {"/proc", "/dev", "/tmp", "/run", "/workspace", "/etc/hosts", "/etc/hostname"}
        for m in s["mounts"]:
            if m["destination"] not in standard:
                self.assertTrue(m["destination"].startswith("/run/"), m)
        run = next(m for m in s["mounts"] if m["destination"] == "/run")
        self.assertEqual(run["type"], "tmpfs")

    def test_the_cli_is_the_host_verified_copy_read_only_and_home_is_the_panels_own(self):
        m = {x["destination"]: x for x in self.spec()["mounts"]}
        cli = m[panel_runtime.RUNTIME_CLI_DIR]
        self.assertEqual(cli["source"], vendor_cli.store_dir(self.cfg, A, 3))
        self.assertEqual(cli["options"], ["bind", "ro", "nosuid", "nodev"])
        home = m[panel_runtime.RUNTIME_HOME]
        self.assertEqual(home["source"], panel_runtime.home_dir(self.cfg, A, 3))
        self.assertTrue(home["source"].startswith(self.cfg.stateDir + "/"))
        self.assertEqual(home["options"], ["bind", "rw", "nosuid", "nodev", "noexec"])

    def test_the_cli_bound_is_the_published_version_the_desktop_extension_runs(self):
        store = vendor_cli.store_dir(self.cfg, A, 3, "2.1.337")
        os.makedirs(store)
        path = os.path.join(store, vendor_cli.MEMBER)
        with open(path, "wb") as f:
            f.write(b"\x7fELF")
        os.chmod(path, 0o755)
        cli = {x["destination"]: x for x in self.spec()["mounts"]}[panel_runtime.RUNTIME_CLI_DIR]
        self.assertEqual(cli["source"], store)
        self.assertEqual(cli["options"], ["bind", "ro", "nosuid", "nodev"])

    def test_network_is_the_panels_own_namespace(self):
        ns = {n["type"]: n for n in self.spec()["linux"]["namespaces"]}
        self.assertEqual(ns["network"], {"type": "network", "path": "/var/run/netns/ezil-panel"})
        self.assertEqual(set(ns), {"pid", "ipc", "uts", "mount", "cgroup", "network"})

    def test_desktop_confinement_and_per_launch_limits(self):
        s = self.spec(memory_mib=1024, pids_limit=256)
        p = s["process"]
        self.assertEqual(p["capabilities"], {"bounding": desktop.CAPS, "effective": desktop.CAPS, "permitted": desktop.CAPS})
        self.assertTrue(p["noNewPrivileges"])
        self.assertEqual(p["apparmorProfile"], self.cfg.apparmorProfile)
        self.assertEqual(s["linux"]["seccomp"], {"defaultAction": "SCMP_ACT_ERRNO", "syscalls": []})
        self.assertEqual(s["linux"]["resources"]["memory"], {"limit": 1024 << 20})
        self.assertEqual(s["linux"]["resources"]["pids"], {"limit": 256})
        self.assertEqual(s["linux"]["cgroupsPath"], self.cfg.cgroupsPath + "-panel-0123456789ab")

    def test_argv_and_env_are_the_host_built_ones_and_nothing_else(self):
        p = self.spec()["process"]
        self.assertEqual(p["args"], [panel_runtime.RUNTIME_CLI, *AUTH])
        env = dict(e.split("=", 1) for e in p["env"])
        self.assertEqual(env, panel_launch.build_env(session()))
        self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], panel_launch.PLACEHOLDER_TOKEN)
        self.assertEqual(env["HOME"], panel_runtime.RUNTIME_HOME)
        dumped = json.dumps(self.spec())
        for leaked in (PROXY_TOKEN, "EZIL_AI_PROXY_TOKEN", "EZIL_AI_BASE_URL", "ezil-profiles"):
            self.assertNotIn(leaked, dumped)

    def test_cwd_is_the_workspace_or_below_it(self):
        for asked, got in (("/workspace", "/workspace"), ("/workspace/app", "/workspace/app"),
                           (None, "/workspace"), ("/", "/workspace"), ("/workspace/../etc", "/workspace"),
                           ("/workspace/./app", "/workspace"), ("/workspaces", "/workspace"), ("/workspace/a\nb", "/workspace"),
                           ("relative", "/workspace"), ("/workspace/" + "a" * 5000, "/workspace")):
            self.assertEqual(self.spec(cwd=asked)["process"]["cwd"], got, asked)

    def test_argv_must_start_with_the_runtime_cli(self):
        for argv in ([], ["/usr/bin/claude", *AUTH], "x"):
            with self.assertRaises(Refused):
                panel_runtime.build_spec(self.cfg, LEASE, argv, self.env, root=self.root, netns_path="/n", launch_id="x")
        with self.assertRaises(Refused):
            panel_runtime.build_spec(self.cfg, LEASE, self.argv, {"A=B": "c"}, root=self.root, netns_path="/n", launch_id="x")

    def test_a_lower_missing_a_mount_destination_is_refused(self):
        for rel in ("run", "workspace", "etc/hosts"):
            d = tempfile.mkdtemp(prefix="ezil-lower-")
            self.addCleanup(shutil.rmtree, d, True)
            with self.assertRaises(Refused, msg=rel):
                panel_runtime.check_lower(lower(d, missing=(rel,)))
        panel_runtime.check_lower(self.root)


class FakePopen:
    def __init__(self, argv, **kw):
        self.argv, self.kw = argv, kw
        self.stdin = self.stdout = self.stderr = None
        self.killed = False
        bundle = argv[argv.index("--bundle") + 1]
        with open(os.path.join(bundle, "config.json")) as f:
            self.spec = json.load(f)
        self.bundle_mode = stat.S_IMODE(os.stat(bundle).st_mode)

    def kill(self):
        self.killed = True

    def wait(self):
        return 0


class Launch(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)
        self.cfg["runcBin"] = "/usr/sbin/runc-fixture"
        self.root = lower(self.d)
        self.runc_calls = []
        p = mock.patch.object(desktop, "runc", side_effect=lambda cfg, *a, **kw: self.runc_calls.append(a))
        p.start()
        self.addCleanup(p.stop)

    def launcher(self):
        self.popens = []

        def popen(argv, **kw):
            fp = FakePopen(argv, **kw)
            self.popens.append(fp)
            return fp
        return panel_runtime.launcher(self.cfg, LEASE, root=self.root, netns="/var/run/netns/ezil-panel", popen=popen)

    def test_each_launch_is_its_own_container_and_bundle(self):
        launch = self.launcher()
        argv, env = panel_launch.build_command(AUTH, session())
        a = launch(argv, env, session(), "/workspace/app")
        b = launch(argv, env, session())
        self.assertNotEqual(a.container_id, b.container_id)
        self.assertRegex(a.container_id, panel_runtime.CONTAINER_ID_RE)
        first = self.popens[0]
        self.assertEqual(first.argv[:4], ["/usr/sbin/runc-fixture", "--root", os.path.join(self.cfg.runDir, "runc"),
                                          "--systemd-cgroup"])
        self.assertEqual(first.argv[4:6], ["run", "--bundle"])
        self.assertEqual(first.argv[-1], a.container_id)
        self.assertEqual(first.kw["env"], {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"})
        self.assertEqual(first.bundle_mode, 0o700)
        self.assertEqual(first.spec["process"]["cwd"], "/workspace/app")
        self.assertEqual(self.popens[1].spec["process"]["cwd"], "/workspace")
        self.assertTrue(os.path.isdir(panel_runtime.home_dir(self.cfg, A, 3)))

    def test_kill_is_runc_kill_and_wait_deletes_the_container_and_bundle(self):
        launch = self.launcher()
        argv, env = panel_launch.build_command(AUTH, session())
        p = launch(argv, env, session())
        bundle = self.popens[0].argv[self.popens[0].argv.index("--bundle") + 1]
        p.kill()
        self.assertEqual(self.runc_calls, [("kill", p.container_id, "KILL")])
        self.assertTrue(self.popens[0].killed)
        self.assertEqual(p.wait(), 0)
        self.assertEqual(self.runc_calls[-1], ("delete", "--force", p.container_id))
        self.assertFalse(os.path.exists(bundle))
        p.wait()
        self.assertEqual(sum(1 for c in self.runc_calls if c[0] == "delete"), 1)

    def test_a_session_with_other_runtime_paths_is_refused(self):
        launch = self.launcher()
        other = panel_launch.PanelSession(computerId=A, generation=3, bootId=BOOT, models=("claude-sonnet-5-5",),
                                          forwarder="http://127.0.0.1:8787")
        argv, env = panel_launch.build_command(AUTH, other)
        with self.assertRaises(Refused):
            launch(argv, env, other)
        self.assertEqual(self.popens, [])

    def test_a_lower_without_its_mount_destinations_gets_no_launcher(self):
        with self.assertRaises(Refused):
            panel_runtime.launcher(self.cfg, LEASE, root=lower(tempfile.mkdtemp(dir=self.d), missing=("run",)), netns="/n")


class DesktopBind(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def mounts(self, lease, mode="desktop"):
        with mock.patch.object(desktop, "_boot_id", return_value=BOOT):
            desktop.build_spec(self.cfg, lease, mode)
        with open(os.path.join(self.cfg.runDir, "bundle", "config.json")) as f:
            return {m["destination"]: m for m in json.load(f)["mounts"]}

    def test_opted_in_own_desktop_binds_this_boots_socket_dir_read_only(self):
        self.cfg["claudePanel"] = {}
        m = self.mounts(LEASE)[desktop.PANEL_CONTAINER_DIR]
        want = panel_channel.socket_dir_for(self.cfg.runDir, A, 3, BOOT)
        self.assertEqual(m["source"], want)
        self.assertEqual(m["options"], ["rbind", "ro", "nosuid", "nodev", "noexec"])
        st = os.stat(want)
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o711)
        self.assertEqual(os.listdir(want), [], "no socket until the panel step serves one")

    def test_no_bind_unless_opted_in_and_never_for_a_pool_or_idle_desktop(self):
        self.assertNotIn(desktop.PANEL_CONTAINER_DIR, self.mounts(LEASE))
        self.cfg["claudePanel"] = {}
        self.assertNotIn(desktop.PANEL_CONTAINER_DIR, self.mounts({"generation": 1, "leaseEpoch": 2}))
        self.assertNotIn(desktop.PANEL_CONTAINER_DIR, self.mounts(LEASE, mode="idle"))

    def test_the_production_socket_path_fits_sun_path(self):
        path = os.path.join(pc_dir := panel_channel.socket_dir_for(config.DEFAULTS["runDir"], A, 2**31 - 1, BOOT),
                            panel_channel.SOCKET_NAME)
        self.assertLessEqual(len(path.encode()), 107, path)
        self.assertNotEqual(pc_dir, panel_channel.socket_dir_for(config.DEFAULTS["runDir"], A, 2**31 - 1, BOOT[::-1]))
        self.assertNotEqual(pc_dir, panel_channel.socket_dir_for(config.DEFAULTS["runDir"], A, 2**31 - 2, BOOT))

    def test_parity_with_the_channel_and_the_wrapper(self):
        self.assertEqual(desktop.PANEL_CONTAINER_DIR, panel_channel.CONTAINER_DIR)
        self.assertEqual(desktop.PANEL_BIND_OPTIONS, panel_channel.BIND_OPTIONS)
        with open(os.path.join(HERE, "..", "..", "..", "worker", "claude-code", "claude-process-wrapper.sh")) as f:
            self.assertIn(f"\npanel_socket={panel_channel.CONTAINER_DIR}/{panel_channel.SOCKET_NAME}\n", f.read())


if __name__ == "__main__":
    unittest.main()
