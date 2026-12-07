#!/usr/bin/env python3
"""Unprivileged unit tests (no root, runc or network) for the host-verified official Claude
Code CLI (vendor_cli.py) and its bind in the desktop spec:
  * either installed folder layout is copied, verified and bound read-only, exec allowed;
  * a wrong digest, a symlinked component or program, a non-regular or oversized program
    publishes nothing and binds nothing, and the desktop still gets a spec;
  * the copy is per computer and generation: never reused without the user's currently
    installed, matching source, never bound for another computer or generation, and every
    other computer's or generation's copy is dropped;
  * short writes are completed, a stalled write aborts, and a temp copy that no longer has
    the pinned digest is never published (checked before the atomic replace);
  * the profiles bind stays noexec, and only a computer's own desktop gets the bind;
  * with a profile index, the single official entry code-server loads picks the version
    (2.1.334 or the auto-updated 2.1.337), copied only at that version's compiled digest and
    bound at that version's own path; anything unsupported or ambiguous binds nothing.
Run: python3 -m unittest -v test_vendor_cli   (from infra/host-agent/test)."""
import contextlib
import hashlib
import io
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

SHIPPED_ALSO = dict(vendor_cli.ALSO_OFFICIAL)   # as shipped, before any test patches it
PROGRAM = b"\x7fELF official claude fixture\n" * 64
OTHER = b"\x7fELF something else\n" * 64
GALLERY, DIRECT = vendor_cli.SOURCES
A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
B = "9f8e7d6c-5b4a-4321-9876-543210fedcba"
LEASE_A = {"generation": 1, "leaseEpoch": 2, "computerId": A}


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


def uninstall(cfg, folder):
    shutil.rmtree(os.path.join(cfg.dataMount, "profiles", "code-server-extensions", folder))


def store(cfg, lease=LEASE_A):
    return vendor_cli.store_dir(cfg, lease["computerId"], lease["generation"])


def published(cfg, lease=LEASE_A):
    return os.path.join(store(cfg, lease), vendor_cli.MEMBER)


class Provision(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def assert_bound(self, binds, lease=LEASE_A):
        self.assertEqual(binds, [(store(self.cfg, lease), vendor_cli.CONTAINER_DIR, ["ro", "nosuid", "nodev"])])
        with open(published(self.cfg, lease), "rb") as f:
            self.assertEqual(f.read(), PROGRAM)
        self.assertEqual(os.stat(published(self.cfg, lease)).st_mode & 0o777, 0o755)
        self.assertFalse(store(self.cfg, lease).startswith(self.cfg.dataMount), "never on the data volume")
        self.assertEqual(os.listdir(store(self.cfg, lease)), [vendor_cli.MEMBER], "no temp left")

    def test_gallery_layout(self):
        install(self.cfg, GALLERY)
        self.assert_bound(vendor_cli.provision(self.cfg, LEASE_A))

    def test_direct_vsix_layout(self):
        install(self.cfg, DIRECT)
        self.assert_bound(vendor_cli.provision(self.cfg, LEASE_A))

    def test_nothing_installed_binds_nothing(self):
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        self.assertFalse(os.path.exists(published(self.cfg)))

    def test_wrong_digest_publishes_nothing(self):
        install(self.cfg, GALLERY, OTHER)
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        self.assertEqual(os.listdir(store(self.cfg)), [])

    def test_other_version_folder_is_never_read(self):
        install(self.cfg, "anthropic.claude-code-2.1.340-linux-x64")
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_symlinked_program_is_refused(self):
        outside = os.path.join(self.d, "outside-claude")
        with open(outside, "wb") as f:
            f.write(PROGRAM)
        d = os.path.dirname(install(self.cfg, GALLERY))
        os.unlink(os.path.join(d, vendor_cli.MEMBER))
        os.symlink(outside, os.path.join(d, vendor_cli.MEMBER))
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        self.assertFalse(os.path.exists(published(self.cfg)))

    def test_symlinked_folder_component_is_refused(self):
        real = os.path.join(self.d, "real-ext")
        os.makedirs(os.path.join(real, vendor_cli.MEMBER_DIR))
        with open(os.path.join(real, vendor_cli.MEMBER_DIR, vendor_cli.MEMBER), "wb") as f:
            f.write(PROGRAM)
        os.symlink(real, os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", GALLERY))
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_non_regular_and_oversized_programs_are_refused(self):
        d = os.path.dirname(install(self.cfg, GALLERY))
        os.unlink(os.path.join(d, vendor_cli.MEMBER))
        os.mkfifo(os.path.join(d, vendor_cli.MEMBER))
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        os.unlink(os.path.join(d, vendor_cli.MEMBER))
        install(self.cfg, GALLERY)
        with mock.patch.object(vendor_cli, "MAX_BYTES", len(PROGRAM) - 1):
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_bad_gallery_copy_falls_back_to_a_good_direct_copy(self):
        install(self.cfg, GALLERY, OTHER)
        install(self.cfg, DIRECT)
        self.assert_bound(vendor_cli.provision(self.cfg, LEASE_A))

    def test_unexpected_errors_never_fail_the_desktop(self):
        install(self.cfg, GALLERY)
        with mock.patch.object(vendor_cli.os, "makedirs", side_effect=PermissionError(13, "denied")):
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])


class Ownership(unittest.TestCase):
    """Invariant 1: no reuse without the user's installed source; never across computers or generations."""

    def setUp(self):
        self.d, self.cfg = scratch(self)

    def test_published_copy_is_not_bound_once_the_source_is_gone(self):
        install(self.cfg, GALLERY)
        self.assertTrue(vendor_cli.provision(self.cfg, LEASE_A))
        uninstall(self.cfg, GALLERY)
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_published_copy_is_not_bound_when_the_source_changed(self):
        install(self.cfg, GALLERY)
        self.assertTrue(vendor_cli.provision(self.cfg, LEASE_A))
        install(self.cfg, GALLERY, OTHER)
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_matching_source_reuses_the_published_copy(self):
        install(self.cfg, GALLERY)
        vendor_cli.provision(self.cfg, LEASE_A)
        with mock.patch.object(vendor_cli, "_copy_verified", side_effect=AssertionError("must reuse")):
            self.assertEqual(len(vendor_cli.provision(self.cfg, LEASE_A)), 1)

    def test_another_computer_never_gets_the_first_owners_copy(self):
        install(self.cfg, GALLERY)
        vendor_cli.provision(self.cfg, LEASE_A)
        uninstall(self.cfg, GALLERY)
        lease_b = {"generation": 1, "leaseEpoch": 2, "computerId": B}
        self.assertEqual(vendor_cli.provision(self.cfg, lease_b), [])
        self.assertFalse(os.path.exists(os.path.join(vendor_cli.root_dir(self.cfg), A)), "first owner's copy dropped")
        install(self.cfg, GALLERY)
        binds = vendor_cli.provision(self.cfg, lease_b)
        self.assertEqual(binds[0][0], store(self.cfg, lease_b))
        self.assertIn(B, binds[0][0])

    def test_a_new_generation_has_its_own_copy_and_the_old_one_is_dropped(self):
        install(self.cfg, GALLERY)
        vendor_cli.provision(self.cfg, LEASE_A)
        lease2 = {**LEASE_A, "generation": 2}
        binds = vendor_cli.provision(self.cfg, lease2)
        self.assertEqual(binds[0][0], store(self.cfg, lease2))
        self.assertEqual(os.listdir(os.path.join(vendor_cli.root_dir(self.cfg), A)), ["g2"])

    def test_invalid_lease_identity_binds_nothing(self):
        install(self.cfg, GALLERY)
        for lease in ({"generation": 1}, {"generation": 1, "computerId": "../../etc"}, {"generation": 1, "computerId": A.upper()},
                      {"generation": "1", "computerId": A}, {"generation": -1, "computerId": A}, {"generation": True, "computerId": A}):
            self.assertEqual(vendor_cli.provision(self.cfg, lease), [])
        self.assertFalse(os.path.exists(vendor_cli.root_dir(self.cfg)))


class CompleteWrite(unittest.TestCase):
    """Invariant 2: complete writes, and the temp copy is re-verified before the atomic replace."""

    def setUp(self):
        self.d, self.cfg = scratch(self)
        install(self.cfg, GALLERY)

    def test_short_writes_are_completed(self):
        real = os.write

        def short(fd, data):
            return real(fd, bytes(data)[:7])
        with mock.patch.object(vendor_cli.os, "write", side_effect=short):
            self.assertEqual(len(vendor_cli.provision(self.cfg, LEASE_A)), 1)
        with open(published(self.cfg), "rb") as f:
            self.assertEqual(f.read(), PROGRAM)

    def test_a_stalled_write_publishes_nothing(self):
        with mock.patch.object(vendor_cli.os, "write", return_value=0):
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        self.assertEqual(os.listdir(store(self.cfg)), [], "no published file, no temp left")

    def test_corrupt_temp_copy_is_never_published(self):
        real_write_all = vendor_cli._write_all

        def corrupt(fd, data):
            real_write_all(fd, bytes(data).replace(b"official", b"tampered"))
        with mock.patch.object(vendor_cli, "_write_all", side_effect=corrupt), \
                mock.patch.object(vendor_cli.os, "replace", side_effect=AssertionError("replace before verify")) as rep:
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        rep.assert_not_called()
        self.assertEqual(os.listdir(store(self.cfg)), [], "no published file, no temp left")


PROGRAM_337 = b"\x7fELF official claude 2.1.337 fixture\n" * 64
NEXT = "2.1.337"


def index(cfg, entries):
    """code-server's extensions.json in the (hostile) profile."""
    with open(os.path.join(cfg.dataMount, "profiles", "code-server-extensions", "extensions.json"), "w") as f:
        f.write(entries if isinstance(entries, str) else json.dumps(entries))


def entry(version, folder=None, ext_id="anthropic.claude-code"):
    return {"identifier": {"id": ext_id}, "version": version,
            "relativeLocation": folder or f"anthropic.claude-code-{version}-linux-x64",
            "metadata": {"targetPlatform": "linux-x64"}}


class ActiveVersion(unittest.TestCase):
    """The version code-server loads (the profile's single official index entry) is the one copied
    and bound, at its own path, and only at a compiled digest."""

    def setUp(self):
        self.d, self.cfg = scratch(self)
        also = mock.patch.object(vendor_cli, "ALSO_OFFICIAL", {NEXT: hashlib.sha256(PROGRAM_337).hexdigest()})
        also.start()
        self.addCleanup(also.stop)

    def bind(self, version):
        return [(vendor_cli.store_dir(self.cfg, A, 1, version), f"/usr/local/lib/ezil/claude-code/{version}", ["ro", "nosuid", "nodev"])]

    def test_auto_updated_337_only_profile_binds_the_users_337_at_its_own_path(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        index(self.cfg, [{"identifier": {"id": "ezil.ezil-models"}, "version": "0.1.0"}, entry(NEXT)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(NEXT))
        with open(os.path.join(vendor_cli.store_dir(self.cfg, A, 1, NEXT), vendor_cli.MEMBER), "rb") as f:
            self.assertEqual(f.read(), PROGRAM_337)

    def test_direct_vsix_layout_of_337(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}", PROGRAM_337)
        index(self.cfg, [entry(NEXT, f"anthropic.claude-code-{NEXT}")])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(NEXT))

    def test_active_334_still_binds_as_before(self):
        install(self.cfg, GALLERY)
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)   # stale folder, not the active one
        index(self.cfg, [entry(vendor_cli.VERSION)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(vendor_cli.VERSION))

    def test_only_the_bound_version_stays_published_across_a_switch(self):
        # The managed panel runs the published version (published_version), so it must be the bound one.
        install(self.cfg, GALLERY)
        index(self.cfg, [entry(vendor_cli.VERSION)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(vendor_cli.VERSION))
        self.assertEqual(vendor_cli.published_version(self.cfg, A, 1), vendor_cli.VERSION)
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        index(self.cfg, [entry(NEXT)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(NEXT))
        self.assertEqual(vendor_cli.published_version(self.cfg, A, 1), NEXT)
        self.assertFalse(os.path.exists(vendor_cli.store_dir(self.cfg, A, 1, vendor_cli.VERSION)))
        index(self.cfg, [entry(vendor_cli.VERSION)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(vendor_cli.VERSION))
        self.assertEqual(vendor_cli.published_version(self.cfg, A, 1), vendor_cli.VERSION)
        # An index naming no supported entry binds nothing, and leaves nothing published.
        index(self.cfg, [entry("2.1.340")])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])
        self.assertIsNone(vendor_cli.published_version(self.cfg, A, 1))

    def test_another_versions_bytes_in_the_337_folder_are_refused(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM)       # 2.1.334's program, renamed
        index(self.cfg, [entry(NEXT)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_unsupported_or_ambiguous_active_entry_binds_nothing_even_with_a_valid_334_folder(self):
        install(self.cfg, GALLERY)
        for entries in ([entry("2.1.340")], [], [entry(vendor_cli.VERSION), entry(NEXT)],
                        [entry(NEXT, GALLERY)], [entry(vendor_cli.VERSION, "../" + GALLERY)],
                        [entry(vendor_cli.VERSION, ext_id="anthropic.claude-code-nightly")],
                        [{**entry(vendor_cli.VERSION), "relativeLocation": None}]):
            index(self.cfg, entries)
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [], entries)

    def test_unreadable_index_falls_back_to_the_pinned_versions_folders_only(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        for bad in ("{not json", json.dumps({"a": 1}), " " * (vendor_cli.MAX_INDEX_BYTES + 1)):
            index(self.cfg, bad)
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [], "2.1.337 only through the index")
        install(self.cfg, GALLERY)
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(vendor_cli.VERSION))

    def test_a_second_start_reuses_the_337_copy_at_its_own_path(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        index(self.cfg, [entry(NEXT)])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(NEXT))
        with mock.patch.object(vendor_cli, "_copy_verified", side_effect=AssertionError("must reuse")):
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(NEXT))

    def test_the_entry_must_name_its_versions_own_linux_folder(self):
        # The right bytes in another platform's folder name are still not what code-server loads for this entry.
        install(self.cfg, f"anthropic.claude-code-{vendor_cli.VERSION}-darwin-arm64")
        index(self.cfg, [entry(vendor_cli.VERSION, f"anthropic.claude-code-{vendor_cli.VERSION}-darwin-arm64")])
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_an_index_one_byte_over_the_cap_is_not_read(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        body = json.dumps([entry(NEXT)])
        with mock.patch.object(vendor_cli, "MAX_INDEX_BYTES", len(body) - 1):
            index(self.cfg, body)
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [], "over the cap: as without an index")
        with mock.patch.object(vendor_cli, "MAX_INDEX_BYTES", len(body)):
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), self.bind(NEXT))

    def test_hostile_index_shapes_never_raise_out_of_provision(self):
        install(self.cfg, GALLERY)
        official = {"identifier": {"id": "anthropic.claude-code"}}
        for bad, expected in (
                (json.dumps([{**official, "version": [], "relativeLocation": GALLERY}]), []),
                (json.dumps([{**official, "version": {}, "relativeLocation": GALLERY}]), []),
                (json.dumps([{**official, "version": vendor_cli.VERSION, "relativeLocation": [GALLERY]}]), []),
                (json.dumps([{"identifier": {"id": {"a": 1}}, "version": vendor_cli.VERSION}]), []),
                ("[" * 200000, self.bind(vendor_cli.VERSION)),       # unparseable: as without an index
        ):
            index(self.cfg, bad)
            log = io.StringIO()
            with contextlib.redirect_stderr(log):
                self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), expected, bad[:80])
            self.assertNotIn("not provisioned", log.getvalue(), "refused by the index checks, not by an exception")
        with mock.patch.object(vendor_cli, "_active", side_effect=TypeError("unexpected")):
            self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_symlinked_index_is_not_followed(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        outside = os.path.join(self.d, "outside.json")
        with open(outside, "w") as f:
            json.dump([entry(NEXT)], f)
        os.symlink(outside, os.path.join(self.cfg.dataMount, "profiles", "code-server-extensions", "extensions.json"))
        self.assertEqual(vendor_cli.provision(self.cfg, LEASE_A), [])

    def test_spec_binds_337_read_only_with_exec_and_profiles_stay_noexec(self):
        install(self.cfg, f"anthropic.claude-code-{NEXT}-linux-x64", PROGRAM_337)
        index(self.cfg, [entry(NEXT)])
        desktop.build_spec(self.cfg, LEASE_A, "desktop")
        with open(os.path.join(self.cfg.runDir, "bundle", "config.json")) as f:
            m = {x["destination"]: x for x in json.load(f)["mounts"]}
        cli = m[f"/usr/local/lib/ezil/claude-code/{NEXT}"]
        self.assertEqual(cli["options"], ["rbind", "ro", "nosuid", "nodev"])
        self.assertNotIn(vendor_cli.CONTAINER_DIR, m)
        self.assertIn("noexec", m["/var/lib/ezil-profiles"]["options"])

    def test_compiled_337_digest_is_the_official_member(self):
        self.assertEqual(SHIPPED_ALSO, {"2.1.337": "e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282"})


class Spec(unittest.TestCase):
    def setUp(self):
        self.d, self.cfg = scratch(self)

    def mounts(self, lease, mode="desktop"):
        desktop.build_spec(self.cfg, lease, mode)
        with open(os.path.join(self.cfg.runDir, "bundle", "config.json")) as f:
            return {m["destination"]: m for m in json.load(f)["mounts"]}

    def test_own_desktop_gets_the_read_only_exec_bind_and_profiles_stay_noexec(self):
        install(self.cfg, GALLERY)
        m = self.mounts(LEASE_A)
        cli = m[vendor_cli.CONTAINER_DIR]
        self.assertEqual(cli["source"], store(self.cfg))
        self.assertEqual(cli["options"], ["rbind", "ro", "nosuid", "nodev"])
        self.assertNotIn("noexec", cli["options"])
        self.assertIn("noexec", m["/var/lib/ezil-profiles"]["options"])
        self.assertIn("rw", m["/var/lib/ezil-profiles"]["options"])

    def test_no_bind_without_a_verified_program(self):
        install(self.cfg, GALLERY, OTHER)
        m = self.mounts(LEASE_A)
        self.assertNotIn(vendor_cli.CONTAINER_DIR, m)
        self.assertIn("noexec", m["/var/lib/ezil-profiles"]["options"])

    def test_pool_warm_desktop_and_other_modes_never_provision(self):
        install(self.cfg, GALLERY)
        with mock.patch.object(vendor_cli, "provision", side_effect=AssertionError("must not run")):
            self.assertNotIn(vendor_cli.CONTAINER_DIR, self.mounts({"generation": 1, "leaseEpoch": 2}))
            self.assertNotIn(vendor_cli.CONTAINER_DIR, self.mounts(LEASE_A, mode="idle"))


if __name__ == "__main__":
    unittest.main()
