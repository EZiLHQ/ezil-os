"""Local archive and filesystem gates for ephemeral CLI delivery; no network."""
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name('stage.py')
spec = importlib.util.spec_from_file_location('ezil_cli_stage', SCRIPT)
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)
VERSION = '0.3.0-standalone.20261110.0'
SOURCE = '9b8668c479179ec814b2a609c4bc4d7f10a8e3c1'
SUPERVISOR = b'#!/usr/bin/env python3\n# reviewed OS supervisor\n'
CLI = (b'#!/usr/bin/env node\n'
       + f'process.stdout.write("ezil {VERSION}\\n");\n'.encode())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fixture(extra=None):
    prefix = f'ezil-cli-{VERSION}/'
    files = {
        prefix + 'dist/ezil.js': CLI,
        prefix + 'package.json': json.dumps({'name': '@ezilhq/cli', 'version': VERSION}).encode(),
        prefix + 'SOURCE.json': json.dumps({'commit': SOURCE, 'version': VERSION}).encode(),
        prefix + 'README.md': b'reviewed public CLI fixture\n',
    }
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w:gz') as archive:
        for name, data in files.items():
            item = tarfile.TarInfo(name)
            item.size = len(data)
            archive.addfile(item, io.BytesIO(data))
        if extra is not None:
            archive.addfile(extra)
    data = output.getvalue()
    pin = {
        'url': f'https://github.com/EZiLHQ/ezil-cli/releases/download/standalone-20261110.0/ezil-cli-{VERSION}.tar.gz',
        'archiveSha256': sha(data), 'cliSha256': sha(CLI), 'supervisorSha256': sha(SUPERVISOR),
        'sourceCommit': SOURCE, 'version': VERSION,
    }
    return data, pin


class RuntimeStage(unittest.TestCase):
    def test_install_is_private_atomic_and_reverified_without_another_fetch(self):
        archive, pin = fixture()
        with tempfile.TemporaryDirectory(prefix='ezil-stage-') as directory:
            root = str(Path(directory) / 'run')
            calls = []
            def fetch(url):
                calls.append(url)
                return archive
            stage.stage(pin, SUPERVISOR, fetch=fetch, root=root, owner=os.geteuid())
            binary = Path(root) / 'bin' / 'ezil'
            self.assertEqual(binary.read_bytes(), CLI)
            self.assertEqual((Path(root) / 'bin' / 'supervise.py').read_bytes(), SUPERVISOR)
            self.assertEqual(binary.stat().st_mode & 0o777, 0o500)
            self.assertEqual((Path(root) / 'bin').stat().st_mode & 0o777, 0o700)
            self.assertEqual(len(calls), 1)
            stage.stage(pin, SUPERVISOR, fetch=fetch, root=root, owner=os.geteuid())
            self.assertEqual(len(calls), 1)
            os.chmod(binary, 0o700)
            binary.write_bytes(b'tampered')
            os.chmod(binary, 0o500)
            stage.stage(pin, SUPERVISOR, fetch=fetch, root=root, owner=os.geteuid())
            self.assertEqual(len(calls), 2)
            self.assertEqual(binary.read_bytes(), CLI)

    def test_cold_node_and_verified_cli_share_one_bootstrap_deadline(self):
        archive, pin = fixture()
        clock = [100.0]
        observed = []

        def run(argv, *, timeout, **options):
            self.assertEqual(argv[1:], ['--version'])
            self.assertEqual(options['stdin'], subprocess.DEVNULL)
            self.assertEqual(options['stderr'], subprocess.DEVNULL)
            self.assertEqual(options['env'], {'PATH': stage.PATH, 'HOME': stage.RUN_DIR})
            # The first AWS disk-backed opens took 2.312 and 6.153 seconds.
            is_node = argv[0] == '/usr/local/bin/node'
            duration = 2.312 if is_node else 6.153
            self.assertGreater(timeout, duration)
            self.assertLessEqual(timeout, stage.VERSION_PROBE_TIMEOUT_SECONDS)
            self.assertLessEqual(clock[0] + timeout, 100 + stage.BOOTSTRAP_TIMEOUT_SECONDS - 1)
            observed.append((Path(argv[0]).name, timeout))
            clock[0] += duration
            output = b'v22.22.3\n' if is_node else f'ezil {VERSION}\n'.encode()
            return subprocess.CompletedProcess(argv, 0, output)

        def fetch(_url):
            clock[0] += 5.5
            return archive

        with tempfile.TemporaryDirectory() as folder, patch.object(stage, 'node_binary', return_value='/usr/local/bin/node'), \
                patch.object(stage.time, 'monotonic', side_effect=lambda: clock[0]), patch.object(stage.subprocess, 'run', side_effect=run):
            stage.stage(pin, SUPERVISOR, fetch=fetch, root=str(Path(folder) / 'run'), owner=os.geteuid())
        self.assertEqual([name for name, _ in observed], ['node', 'ezil'])
        self.assertLess(observed[1][1], observed[0][1])

    def test_host_absolute_deadline_includes_cold_interpreter_and_both_probes(self):
        archive, pin = fixture()
        # Host entered the 35s public phase at 100; snapshot-backed interpreter/imports consumed 10.3s.
        clock = [110.3]
        waits = []
        def version(argv, *, timeout, **kwargs):
            waits.append(timeout)
            clock[0] += 6
            output = b'v22.22.3\n' if len(waits) == 1 else f'ezil {VERSION}\n'.encode()
            return subprocess.CompletedProcess(argv, 0, output)
        with tempfile.TemporaryDirectory() as folder, patch.object(stage, 'node_binary', return_value='/bin/node'), \
                patch.object(stage.time, 'monotonic', side_effect=lambda: clock[0]), patch.object(stage.subprocess, 'run', side_effect=version):
            stage.stage(pin, SUPERVISOR, fetch=lambda _: archive, root=str(Path(folder) / 'run'),
                        owner=os.geteuid(), public_deadline=135)
        self.assertEqual(len(waits), 2)
        self.assertAlmostEqual(waits[0], 23.7)
        self.assertAlmostEqual(waits[1], 17.7)

    def test_invalid_or_expired_host_deadlines_refuse_before_subprocess(self):
        with patch.object(stage.time, 'monotonic', return_value=100), patch.object(stage.subprocess, 'run') as run:
            for deadline in (float('inf'), float('nan'), 99, 100, 100.999, 146):
                with self.subTest(deadline=deadline), self.assertRaisesRegex(stage.StageError, 'bootstrap deadline'):
                    stage.stage({}, b'', public_deadline=deadline)
            run.assert_not_called()

    def test_exhausted_budget_refuses_before_spawning(self):
        with patch.object(stage.time, 'monotonic', return_value=17), patch.object(stage.subprocess, 'run') as run:
            with self.assertRaisesRegex(stage.StageError, 'bootstrap deadline'):
                stage.probe_timeout(17)
            run.assert_not_called()

    def test_stuck_version_process_is_terminated_and_reaped(self):
        with tempfile.TemporaryDirectory() as folder:
            pidfile = Path(folder) / 'pid'
            script = ("import os, sys, time\nfrom pathlib import Path\n"
                      "Path(sys.argv[1]).write_text(str(os.getpid()))\ntime.sleep(30)")
            with self.assertRaises(subprocess.TimeoutExpired):
                stage.command_version([sys.executable, '-c', script, str(pidfile)], b'expected', .5)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(pidfile.read_text()), 0)

    def test_wrong_cli_output_is_refused(self):
        with self.assertRaisesRegex(stage.StageError, 'version mismatch'):
            stage.command_version([sys.executable, '-c', "print('wrong')"], b'expected', 1)

    def test_wrong_archive_hash_never_installs_cli(self):
        archive, pin = fixture()
        pin['archiveSha256'] = '0' * 64
        with tempfile.TemporaryDirectory(prefix='ezil-stage-') as directory:
            root = str(Path(directory) / 'run')
            with self.assertRaises(stage.StageError):
                stage.stage(pin, SUPERVISOR, fetch=lambda _: archive, root=root, owner=os.geteuid())
            self.assertFalse((Path(root) / 'bin' / 'ezil').exists())

    def test_symlink_bin_and_archive_link_are_refused(self):
        archive, pin = fixture()
        with tempfile.TemporaryDirectory(prefix='ezil-stage-') as directory:
            root = Path(directory) / 'run'
            root.mkdir(mode=0o700)
            (root / 'bin').symlink_to(directory)
            with self.assertRaises(stage.StageError):
                stage.stage(pin, SUPERVISOR, fetch=lambda _: archive, root=str(root), owner=os.geteuid())
        link = tarfile.TarInfo(f'ezil-cli-{VERSION}/surprise')
        link.type = tarfile.SYMTYPE
        link.linkname = '/etc/passwd'
        poisoned, pin = fixture(link)
        with self.assertRaises(stage.StageError):
            stage.cli_from_archive(poisoned, pin)

    def test_duplicate_unselected_archive_member_is_refused(self):
        duplicate = tarfile.TarInfo(f'ezil-cli-{VERSION}/README.md')
        duplicate.size = 0
        poisoned, pin = fixture(duplicate)
        with self.assertRaises(stage.StageError):
            stage.cli_from_archive(poisoned, pin)

    def test_unapproved_url_and_old_node_are_refused(self):
        _, pin = fixture()
        pin['url'] = 'https://example.com/ezil-cli.tar.gz'
        with self.assertRaises(stage.StageError):
            stage.validate_pin(pin)
        with patch.object(stage, 'node_binary', return_value='/bin/sh'):
            with self.assertRaises(stage.StageError):
                stage.check_node()


if __name__ == '__main__':
    unittest.main()
