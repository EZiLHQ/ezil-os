#!/usr/bin/env python3
"""Unprivileged unit tests (no root, runc or network) for the host-verified official Codex
extension tree (vendor_codex.py) and its bind in the desktop spec:
  * the shipped manifest is the pinned official build (version, tree, file count, digests);
  * either installed folder layout is copied file by file, verified and bound read-only,
    exec allowed, over the extension's own bin/linux-x86_64, after the noexec profiles bind;
  * only manifest files are copied, with the manifest modes; a wrong digest, a missing,
    resized, symlinked or non-regular file, or a symlinked directory binds nothing;
  * the copy is per computer and generation and is bound only while the user's installed
    tree still matches; invalid lease identity binds nothing;
  * short writes are completed and a corrupt temp tree is never renamed into place.
Run: python3 -m unittest -v test_vendor_codex   (from infra/host-agent/test)."""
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
from ezil_host import codex_guest, config, desktop, vendor_cli, vendor_codex  # noqa: E402

V = "9.9.9"
TREE = {"codex": (0o755, b"\x7fELF codex fixture\n" * 50),
        "codex-resources/bwrap": (0o755, b"\x7fELF bwrap fixture\n" * 20),
        "codex-path/rg": (0o755, b"\x7fELF rg fixture\n" * 20),
        "voice/lib/libz.so.1": (0o555, b"\x7fELF libz fixture\n" * 20),
        "codex-package.json": (0o644, b'{"name":"codex"}\n')}
DIRS = ("codex-path", "codex-resources", "voice", "voice/lib")
GALLERY, DIRECT = f"openai.chatgpt-{V}-linux-x64", f"openai.chatgpt-{V}"
A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
B = "9f8e7d6c-5b4a-4321-9876-543210fedcba"
LEASE_A = {"generation": 1, "leaseEpoch": 2, "computerId": A}


def scratch(test):
    limits = mock.patch.object(desktop, "host_limits", return_value=(200000, 3584 * 1024**2))
    limits.start()
    test.addCleanup(limits.stop)
    files = tuple((p, m, len(b), hashlib.sha256(b).hexdigest()) for p, (m, b) in sorted(TREE.items()))
    for name, value in (("VERSION", V), ("FILES", files), ("DIRS", DIRS), ("SOURCES", (GALLERY, DIRECT))):
        p = mock.patch.object(vendor_codex, name, value)
        p.start()
        test.addCleanup(p.stop)
    d = tempfile.mkdtemp(prefix="ezil-vendor-codex-unit-")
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


def tree_dir(cfg, folder):
    return os.path.join(cfg.dataMount, "profiles", "code-server-extensions", folder, "bin", "linux-x86_64")


def install(cfg, folder, override=None, extra=True):
    """The installed extension as code-server leaves it (installed modes differ from the zip's)."""
    root = tree_dir(cfg, folder)
    for rel, (_mode, data) in TREE.items():
        p = os.path.join(root, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write((override or {}).get(rel, data))
        os.chmod(p, 0o644)
    if extra:
        with open(os.path.join(root, "not-in-manifest"), "wb") as f:
            f.write(b"extra")
    return root


def uninstall(cfg, folder):
    shutil.rmtree(os.path.join(cfg.dataMount, "profiles", "code-server-extensions", folder))


def store(cfg, lease=LEASE_A):
    return vendor_codex.store_dir(cfg, lease["computerId"], lease["generation"])


class Manifest(unittest.TestCase):
    def test_shipped_manifest_is_the_pinned_official_build(self):
        with open(os.path.join(HERE, "..", "lib", "ezil_host", "vendor_codex_manifest.json")) as f:
            m = json.load(f)
        self.assertEqual((m["extension"], m["version"], m["targetPlatform"], m["tree"]),
                         ("openai.chatgpt", "26.51123.101703", "linux-x64", "bin/linux-x86_64"))
        self.assertEqual(m["vsixSha256"], "5b233f5c7992439a352c9292c406d6ffb15572226dfc16771dc3ba636d3e61d5")
        paths = {f["path"]: f for f in m["files"]}
        self.assertEqual(len(paths), 44)
        self.assertEqual(paths["codex"]["sha256"], "d4ecbfd77bf580de8e10c5c6f1044939e85f239338cb47b865bfae282d664dcc")
        self.assertEqual(paths["codex"]["mode"], "0o755")
        self.assertIn("codex-resources/bwrap", paths)
        self.assertIn("codex-path/rg", paths)
        for f in m["files"]:
            self.assertRegex(f["sha256"], r"^[0-9a-f]{64}$")
            self.assertFalse(f["path"].startswith("/") or ".." in f["path"].split("/"))
            self.assertIn(int(f["mode"], 8), (0o755, 0o555, 0o644))


class Provision(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def assert_bound(self, binds, folder=GALLERY, lease=LEASE_A):
        dst = store(self.cfg, lease)
        self.assertEqual(binds, [(dst, f"/var/lib/ezil-profiles/code-server-extensions/{folder}/bin/linux-x86_64",
                                  ["ro", "nosuid", "nodev"])])
        for rel, (mode, data) in TREE.items():
            path = os.path.join(dst, vendor_codex.published_name(rel))
            with open(path, "rb") as f:
                self.assertEqual(f.read(), data)
            self.assertEqual(os.stat(path).st_mode & 0o777, mode, rel)
        # The vendor's codex is codex.vendor; codex is the pinned EZiL wrapper, next to the pinned relay.
        for name, mode, data, pin in ((codex_guest.WRAPPER_NAME, 0o755, codex_guest.WRAPPER, codex_guest.WRAPPER_SHA256),
                                      (codex_guest.RELAY_NAME, 0o644, codex_guest.RELAY, codex_guest.RELAY_SHA256)):
            with open(os.path.join(dst, name), "rb") as f:
                got = f.read()
            self.assertEqual((got, hashlib.sha256(got).hexdigest()), (data, pin), name)
            self.assertEqual(os.stat(os.path.join(dst, name)).st_mode & 0o777, mode, name)
        self.assertEqual(sorted(n for n in os.listdir(dst) if os.path.isfile(os.path.join(dst, n))),
                         sorted({"codex", "codex.vendor", "codex-relay.mjs", "codex-package.json"}))
        self.assertTrue(vendor_codex.guest_ready(self.cfg, lease["computerId"], lease["generation"]))
        self.assertFalse(os.path.exists(os.path.join(dst, "not-in-manifest")), "only manifest files are copied")
        self.assertFalse(dst.startswith(self.cfg.dataMount), "never on the data volume")
        self.assertEqual([n for n in os.listdir(os.path.dirname(dst)) if n.endswith(".tmp")], [], "no temp left")

    def test_gallery_layout(self):
        install(self.cfg, GALLERY)
        self.assert_bound(vendor_codex.provision(self.cfg, LEASE_A))

    def test_direct_vsix_layout(self):
        install(self.cfg, DIRECT)
        self.assert_bound(vendor_codex.provision(self.cfg, LEASE_A), DIRECT)

    def test_nothing_installed_or_another_version_binds_nothing(self):
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])
        install(self.cfg, "openai.chatgpt-9.9.10-linux-x64")
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])

    def test_any_wrong_file_binds_nothing(self):
        install(self.cfg, GALLERY, {"voice/lib/libz.so.1": b"\x7fELF tampered!!\n" * 20})
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])
        self.assertFalse(os.path.exists(store(self.cfg)))

    def test_missing_or_resized_file_binds_nothing(self):
        root = install(self.cfg, GALLERY)
        os.unlink(os.path.join(root, "codex-path", "rg"))
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])
        install(self.cfg, GALLERY, {"codex": b"\x7fELF codex fixture\n" * 51})
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])

    def test_symlinked_file_or_directory_is_refused(self):
        root = install(self.cfg, GALLERY)
        outside = os.path.join(self.d, "outside")
        shutil.copytree(os.path.join(root, "codex-resources"), outside)
        shutil.rmtree(os.path.join(root, "codex-resources"))
        os.symlink(outside, os.path.join(root, "codex-resources"))
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])
        os.unlink(os.path.join(root, "codex-resources"))
        install(self.cfg, GALLERY)
        os.unlink(os.path.join(root, "codex"))
        with open(os.path.join(self.d, "codex-elsewhere"), "wb") as f:
            f.write(TREE["codex"][1])
        os.symlink(os.path.join(self.d, "codex-elsewhere"), os.path.join(root, "codex"))
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])

    def test_symlinked_extension_folder_is_refused(self):
        real = os.path.join(self.d, "real-ext")
        install(self.cfg, GALLERY)
        shutil.move(os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", GALLERY), real)
        os.symlink(real, os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", GALLERY))
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])

    def test_no_reuse_after_uninstall_or_change_and_reuse_with_a_match(self):
        install(self.cfg, GALLERY)
        self.assertTrue(vendor_codex.provision(self.cfg, LEASE_A))
        with mock.patch.object(vendor_codex, "_copy_tree", side_effect=AssertionError("must reuse")):
            self.assertEqual(len(vendor_codex.provision(self.cfg, LEASE_A)), 1)
        install(self.cfg, GALLERY, {"codex-path/rg": b"\x7fELF other rg   \n" * 20})
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])
        uninstall(self.cfg, GALLERY)
        self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])

    def test_stored_copy_with_a_wrong_mode_or_owner_is_never_reused(self):
        install(self.cfg, GALLERY)
        self.assert_bound(vendor_codex.provision(self.cfg, LEASE_A))
        dst = store(self.cfg)
        self.assertTrue(vendor_codex._published(dst))
        # A mode drift on one stored file: not reused, rebuilt with the manifest modes.
        os.chmod(os.path.join(dst, "codex-path", "rg"), 0o777)
        self.assertFalse(vendor_codex._published(dst))
        with mock.patch.object(vendor_codex, "_copy_tree", wraps=vendor_codex._copy_tree) as copy:
            self.assert_bound(vendor_codex.provision(self.cfg, LEASE_A))
        copy.assert_called_once()
        # A tree the host's uid does not own: never published, never bound.
        with mock.patch.object(vendor_codex.os, "geteuid", return_value=os.geteuid() + 1):
            self.assertFalse(vendor_codex._published(dst))
            self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])

    def test_another_computer_never_gets_the_first_owners_copy(self):
        install(self.cfg, GALLERY)
        vendor_codex.provision(self.cfg, LEASE_A)
        uninstall(self.cfg, GALLERY)
        lease_b = {"generation": 1, "leaseEpoch": 2, "computerId": B}
        self.assertEqual(vendor_codex.provision(self.cfg, lease_b), [])
        self.assertFalse(os.path.exists(os.path.join(vendor_cli.root_dir(self.cfg), A)))

    def test_invalid_lease_identity_binds_nothing(self):
        install(self.cfg, GALLERY)
        for lease in ({"generation": 1}, {"generation": 1, "computerId": "../x"}, {"generation": -1, "computerId": A}):
            self.assertEqual(vendor_codex.provision(self.cfg, lease), [])

    def test_short_writes_are_completed(self):
        install(self.cfg, GALLERY)
        real = os.write
        with mock.patch.object(vendor_cli.os, "write", side_effect=lambda fd, data: real(fd, bytes(data)[:5])):
            self.assert_bound(vendor_codex.provision(self.cfg, LEASE_A))

    def test_corrupt_temp_tree_is_never_renamed_into_place(self):
        install(self.cfg, GALLERY)
        real_write_all = vendor_cli._write_all
        with mock.patch.object(vendor_cli, "_write_all", side_effect=lambda fd, data: real_write_all(fd, bytes(data).replace(b"rg", b"xx"))), \
                mock.patch.object(vendor_codex.os, "rename", side_effect=AssertionError("rename before verify")) as ren:
            self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [])
        ren.assert_not_called()
        self.assertFalse(os.path.exists(store(self.cfg)))
        self.assertEqual([n for n in os.listdir(os.path.dirname(store(self.cfg))) if n.endswith(".tmp")], [])


class GuestFiles(unittest.TestCase):
    """The EZiL wrapper and relay in the published tree (contract §3)."""

    def setUp(self):
        self.d, self.cfg = scratch(self)

    def test_the_constants_match_their_pins(self):
        self.assertEqual(hashlib.sha256(codex_guest.WRAPPER).hexdigest(), codex_guest.WRAPPER_SHA256)
        self.assertEqual(hashlib.sha256(codex_guest.RELAY).hexdigest(), codex_guest.RELAY_SHA256)
        self.assertTrue(codex_guest.WRAPPER.startswith(b"#!/bin/sh\n"))
        self.assertEqual(vendor_codex.published_name("codex"), "codex.vendor")
        self.assertEqual(vendor_codex.published_name("codex-path/rg"), "codex-path/rg")

    def test_a_tampered_wrapper_or_relay_is_never_published(self):
        install(self.cfg, GALLERY)
        for i in range(2):
            extras = list(codex_guest.EXTRAS)
            name, mode, data, pin = extras[i]
            extras[i] = (name, mode, data + b"\n# injected\n", pin)
            with mock.patch.object(codex_guest, "EXTRAS", tuple(extras)):
                self.assertEqual(vendor_codex.provision(self.cfg, LEASE_A), [], name)
            self.assertFalse(os.path.exists(store(self.cfg)), name)
            self.assertEqual([n for n in os.listdir(os.path.dirname(store(self.cfg))) if n.endswith(".tmp")], [])

    def test_a_published_tree_whose_wrapper_changed_on_disk_is_rebuilt(self):
        install(self.cfg, GALLERY)
        self.assertTrue(vendor_codex.provision(self.cfg, LEASE_A))
        dst = store(self.cfg)
        os.chmod(os.path.join(dst, "codex"), 0o755)
        with open(os.path.join(dst, "codex"), "ab") as f:
            f.write(b"exec /bin/sh\n")
        self.assertFalse(vendor_codex._published(dst))
        self.assertFalse(vendor_codex.guest_ready(self.cfg, A, 1))
        with mock.patch.object(vendor_codex, "_copy_tree", wraps=vendor_codex._copy_tree) as copy:
            self.assertTrue(vendor_codex.provision(self.cfg, LEASE_A))
        copy.assert_called_once()
        with open(os.path.join(dst, "codex"), "rb") as f:
            self.assertEqual(f.read(), codex_guest.WRAPPER)

    def test_a_tree_published_before_the_wrapper_existed_is_never_reused(self):
        # The earlier layout: codex is the vendor binary itself, no codex.vendor, no relay.
        dst = store(self.cfg)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        old = install(self.cfg, "old-layout", extra=False)
        for rel, (mode, _data) in TREE.items():
            os.chmod(os.path.join(old, rel), mode)
        shutil.copytree(old, dst, symlinks=True)
        self.assertFalse(vendor_codex._published(dst))
        self.assertFalse(vendor_codex.guest_ready(self.cfg, A, 1))
        install(self.cfg, GALLERY)
        self.assertTrue(vendor_codex.provision(self.cfg, LEASE_A))
        self.assertTrue(vendor_codex._published(dst))
        with open(os.path.join(dst, "codex"), "rb") as f:
            self.assertEqual(f.read(), codex_guest.WRAPPER)

    def test_guest_ready_needs_a_root_owned_executable_vendor_binary(self):
        install(self.cfg, GALLERY)
        vendor_codex.provision(self.cfg, LEASE_A)
        self.assertTrue(vendor_codex.guest_ready(self.cfg, A, 1))
        self.assertEqual(vendor_codex.vendor_binary(self.cfg, A, 1), os.path.join(store(self.cfg), "codex.vendor"))
        os.chmod(vendor_codex.vendor_binary(self.cfg, A, 1), 0o644)
        self.assertFalse(vendor_codex.guest_ready(self.cfg, A, 1))
        self.assertFalse(vendor_codex.guest_ready(self.cfg, B, 1))


class Spec(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def mounts(self, lease, mode="desktop"):
        desktop.build_spec(self.cfg, lease, mode)
        with open(os.path.join(self.cfg.runDir, "bundle", "config.json")) as f:
            return json.load(f)["mounts"]

    def test_codex_tree_mounts_read_only_exec_on_top_of_the_noexec_profiles(self):
        install(self.cfg, GALLERY)
        mounts = self.mounts(LEASE_A)
        dests = [m["destination"] for m in mounts]
        target = f"/var/lib/ezil-profiles/code-server-extensions/{GALLERY}/bin/linux-x86_64"
        self.assertGreater(dests.index(target), dests.index("/var/lib/ezil-profiles"), "after the profiles bind")
        codex = mounts[dests.index(target)]
        self.assertEqual(codex["options"], ["rbind", "ro", "nosuid", "nodev"])
        self.assertEqual(codex["source"], store(self.cfg))
        self.assertIn("noexec", mounts[dests.index("/var/lib/ezil-profiles")]["options"])

    def test_pool_warm_desktop_never_provisions(self):
        install(self.cfg, GALLERY)
        with mock.patch.object(vendor_codex, "provision", side_effect=AssertionError("must not run")):
            self.mounts({"generation": 1, "leaseEpoch": 2})


if __name__ == "__main__":
    unittest.main()
