#!/usr/bin/env python3
"""Unprivileged unit tests (no root, runc or network) for the host-verified official Claude
Code CLI (vendor_cli.py) and its bind in the desktop spec:
  * either installed folder layout is copied, verified and bound read-only, exec allowed;
  * a wrong digest, a symlinked component or program, a non-regular or oversized program
    publishes nothing and binds nothing, and the desktop still gets a spec;
  * a published copy is reused, and a tampered one is replaced from a good source or dropped;
  * the profiles bind stays noexec, and only a computer's own desktop gets the bind.
Run: python3 -m unittest -v test_vendor_cli   (from infra/host-agent/test)."""
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import config, desktop, vendor_cli  # noqa: E402

PROGRAM = b"\x7fELF official claude fixture\n" * 64
OTHER = b"\x7fELF something else\n" * 64
GALLERY, DIRECT = vendor_cli.SOURCES


def scratch(test):
    limits = mock.patch.object(desktop, "host_limits", return_value=(200000, 3584 * 1024**2))
    limits.start()
    test.addCleanup(limits.stop)
    pin = mock.patch.object(vendor_cli, "SHA256", hashlib.sha256(PROGRAM).hexdigest())
    pin.start()
    test.addCleanup(pin.stop)
    d = tempfile.mkdtemp(prefix="ezil-vendor-cli-unit-")
    test.addCleanup(shutil.rmtree, d, True)
    for sub in ("state", "run", "data/profiles/code-server-extensions", "etc"):
        os.makedirs(os.path.join(d, sub), mode=0o700)
    with open(os.path.join(d, "etc", "image-config.json"), "w") as f:
        json.dump({"Env": ["PATH=/usr/bin:/bin"], "WorkingDir": "/"}, f)
    with open(os.path.join(d, "etc", "seccomp.json"), "w") as f:
        json.dump({"defaultAction": "SCMP_ACT_ERRNO", "syscalls": []}, f)
    cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
    cfg.update(stateDir=os.path.join(d, "state"), runDir=os.path.join(d, "run"), dataMount=os.path.join(d, "data"),
               imageConfigFile=os.path.join(d, "etc", "image-config.json"), seccompProfile=os.path.join(d, "etc", "seccomp.json"))
    return d, cfg


def install(cfg, folder, data=PROGRAM, mode=0o755):
    """What code-server leaves in the (noexec) profile: <folder>/resources/native-binary/claude."""
    d = os.path.join(cfg.dataMount, "profiles", "code-server-extensions", folder, vendor_cli.MEMBER_DIR)
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, vendor_cli.MEMBER)
    with open(p, "wb") as f:
        f.write(data)
    os.chmod(p, mode)
    return p


def published(cfg):
    return os.path.join(vendor_cli.store_dir(cfg), vendor_cli.MEMBER)


class Provision(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def assert_bound(self, binds):
        self.assertEqual(binds, [(vendor_cli.store_dir(self.cfg), vendor_cli.CONTAINER_DIR, ["ro", "nosuid", "nodev"])])
        with open(published(self.cfg), "rb") as f:
            self.assertEqual(f.read(), PROGRAM)
        self.assertEqual(os.stat(published(self.cfg)).st_mode & 0o777, 0o755)
        self.assertFalse(vendor_cli.store_dir(self.cfg).startswith(self.cfg.dataMount), "never on the data volume")
        self.assertEqual([n for n in os.listdir(vendor_cli.store_dir(self.cfg))], [vendor_cli.MEMBER], "no temp left")

    def test_gallery_layout(self):
        install(self.cfg, GALLERY)
        self.assert_bound(vendor_cli.provision(self.cfg))

    def test_direct_vsix_layout(self):
        install(self.cfg, DIRECT)
        self.assert_bound(vendor_cli.provision(self.cfg))

    def test_nothing_installed_binds_nothing(self):
        self.assertEqual(vendor_cli.provision(self.cfg), [])
        self.assertFalse(os.path.exists(published(self.cfg)))

    def test_wrong_digest_publishes_nothing(self):
        install(self.cfg, GALLERY, OTHER)
        self.assertEqual(vendor_cli.provision(self.cfg), [])
        self.assertEqual(os.listdir(vendor_cli.store_dir(self.cfg)), [])

    def test_other_version_folder_is_never_read(self):
        install(self.cfg, "anthropic.claude-code-2.1.340-linux-x64")
        self.assertEqual(vendor_cli.provision(self.cfg), [])

    def test_symlinked_program_is_refused(self):
        outside = os.path.join(self.d, "outside-claude")
        with open(outside, "wb") as f:
            f.write(PROGRAM)
        d = os.path.dirname(install(self.cfg, GALLERY))
        os.unlink(os.path.join(d, vendor_cli.MEMBER))
        os.symlink(outside, os.path.join(d, vendor_cli.MEMBER))
        self.assertEqual(vendor_cli.provision(self.cfg), [])
        self.assertFalse(os.path.exists(published(self.cfg)))

    def test_symlinked_folder_component_is_refused(self):
        real = os.path.join(self.d, "real-ext")
        os.makedirs(os.path.join(real, vendor_cli.MEMBER_DIR))
        with open(os.path.join(real, vendor_cli.MEMBER_DIR, vendor_cli.MEMBER), "wb") as f:
            f.write(PROGRAM)
        os.symlink(real, os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", GALLERY))
        self.assertEqual(vendor_cli.provision(self.cfg), [])

    def test_non_regular_and_oversized_programs_are_refused(self):
        d = os.path.dirname(install(self.cfg, GALLERY))
        os.unlink(os.path.join(d, vendor_cli.MEMBER))
        os.mkfifo(os.path.join(d, vendor_cli.MEMBER))
        self.assertEqual(vendor_cli.provision(self.cfg), [])
        os.unlink(os.path.join(d, vendor_cli.MEMBER))
        install(self.cfg, GALLERY)
        with mock.patch.object(vendor_cli, "MAX_BYTES", len(PROGRAM) - 1):
            self.assertEqual(vendor_cli.provision(self.cfg), [])

    def test_bad_gallery_copy_falls_back_to_a_good_direct_copy(self):
        install(self.cfg, GALLERY, OTHER)
        install(self.cfg, DIRECT)
        self.assert_bound(vendor_cli.provision(self.cfg))

    def test_published_copy_is_reused_without_a_source(self):
        install(self.cfg, GALLERY)
        vendor_cli.provision(self.cfg)
        shutil.rmtree(os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", GALLERY))
        self.assert_bound(vendor_cli.provision(self.cfg))

    def test_tampered_published_copy_is_replaced_or_dropped(self):
        install(self.cfg, GALLERY)
        vendor_cli.provision(self.cfg)
        with open(published(self.cfg), "wb") as f:
            f.write(OTHER)
        os.chmod(published(self.cfg), 0o755)
        self.assert_bound(vendor_cli.provision(self.cfg))
        with open(published(self.cfg), "wb") as f:
            f.write(OTHER)
        shutil.rmtree(os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", GALLERY))
        self.assertEqual(vendor_cli.provision(self.cfg), [])

    def test_unexpected_errors_never_fail_the_desktop(self):
        with mock.patch.object(vendor_cli.os, "makedirs", side_effect=PermissionError(13, "denied")):
            self.assertEqual(vendor_cli.provision(self.cfg), [])


class Spec(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def mounts(self, lease, mode="desktop"):
        desktop.build_spec(self.cfg, lease, mode)
        with open(os.path.join(self.cfg.runDir, "bundle", "config.json")) as f:
            return {m["destination"]: m for m in json.load(f)["mounts"]}

    def test_own_desktop_gets_the_read_only_exec_bind_and_profiles_stay_noexec(self):
        install(self.cfg, GALLERY)
        m = self.mounts({"generation": 1, "leaseEpoch": 2, "computerId": "c-1"})
        cli = m[vendor_cli.CONTAINER_DIR]
        self.assertEqual(cli["source"], vendor_cli.store_dir(self.cfg))
        self.assertEqual(cli["options"], ["rbind", "ro", "nosuid", "nodev"])
        self.assertNotIn("noexec", cli["options"])
        self.assertIn("noexec", m["/var/lib/ezil-profiles"]["options"])
        self.assertIn("rw", m["/var/lib/ezil-profiles"]["options"])

    def test_no_bind_without_a_verified_program(self):
        install(self.cfg, GALLERY, OTHER)
        m = self.mounts({"generation": 1, "leaseEpoch": 2, "computerId": "c-1"})
        self.assertNotIn(vendor_cli.CONTAINER_DIR, m)
        self.assertIn("noexec", m["/var/lib/ezil-profiles"]["options"])

    def test_pool_warm_desktop_and_other_modes_never_provision(self):
        install(self.cfg, GALLERY)
        with mock.patch.object(vendor_cli, "provision", side_effect=AssertionError("must not run")):
            self.assertNotIn(vendor_cli.CONTAINER_DIR, self.mounts({"generation": 1, "leaseEpoch": 2}))
            self.assertNotIn(vendor_cli.CONTAINER_DIR, self.mounts({"generation": 1, "leaseEpoch": 2, "computerId": "c-1"}, mode="idle"))


if __name__ == "__main__":
    unittest.main()
