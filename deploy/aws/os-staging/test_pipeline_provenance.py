import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from staging_candidate import OWNER_PERMIT_MARKER, OWNER_PERMIT_SOURCES, PINNED, RENDERER, prepare, require_legacy_graph
from source_provenance import git


class StagingPipelineTests(unittest.TestCase):
    def setUp(self):
        self.contract = {'schema': 1, 'enabled': True, 'release_ref': 'refs/heads/fixture-only',
                         'delivery_role_arn': 'arn:aws:iam::452630323510:role/fixture-only', **PINNED}
        # This role/ref exist only in unit fixtures. No real authorization is asserted.
        self.request = {**PINNED, 'ref': 'refs/heads/fixture-only', 'source': 'a' * 40,
                        'base': 'b' * 40, 'previous_app_source': 'c' * 40, 'worker_source': 'd' * 40,
                        'tag': 'candidate', 'previous_app_tag': 'previous',
                        'worker_action': 'retain', 'worker_version': '11111111-1111-1111-1111-111111111111',
                        'desktop_digest': 'sha256:' + 'f' * 64, 'rollback_format': 'install-verified',
                        'rollback_reviewed': True, 'previous_receipt_sha256': '9' * 64,
                        **{k: 'e' * 64 for k in ('receipt_sha256', 'previous_app_archive_sha256',
                                                'previous_runtime_archive_sha256', 'worker_bundle_sha256')}}

    def test_checked_in_staging_branch_is_bound_without_enabling_delivery(self):
        contract = json.loads(Path(__file__).with_name('pipeline.json').read_text())
        self.assertFalse(contract['enabled'])
        self.assertEqual(contract['release_ref'], 'refs/heads/release/os-staging')
        self.assertIsNone(contract['delivery_role_arn'])
        with self.assertRaisesRegex(ValueError, 'disabled'):
            prepare(contract, self.request)

    def test_target_branch_identity_and_rollback_refusals(self):
        for key, value in [('app_origin', 'https://ezil-os-staging.vercel.app'),
                           ('instance_id', 'i-00000000000000000'), ('artifact_prefix', 'os/images/'),
                           ('worker_name', 'ezil-os-worker'), ('ref', 'refs/heads/other'),
                           ('desktop_digest', 'latest'), ('worker_action', 'deploy'),
                           ('rollback_reviewed', False), ('receipt_sha256', ''),
                           # The unverified legacy rollback, or a verified one without its own receipt pin.
                           ('rollback_format', 'legacy-two-archive'), ('previous_receipt_sha256', ''),
                           ('previous_receipt_sha256', 'e' * 63)]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                prepare(self.contract, {**self.request, key: value})
        for key, value in [('release_ref', None), ('delivery_role_arn', None),
                           ('delivery_role_arn', PINNED['lease_role_arn'])]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                prepare({**self.contract, key: value}, self.request)

    def test_valid_handoff_remains_review_only_and_uses_verified_install(self):
        result = prepare(self.contract, self.request)
        self.assertFalse(result['deployment_authorized'])
        self.assertEqual(result['install_argv'][2:], ['install-verified', 'candidate', 'a' * 40, 'e' * 64])
        self.assertEqual(result['rollback_argv'][2:], ['install-verified', 'previous', 'c' * 40, '9' * 64])
        self.assertEqual(result['rollback']['mode'], 'manual-install-verified')
        self.assertIs(result['rollback']['automatic'], False)
        self.assertEqual(result['candidate']['worker_action'], 'retain')

    def test_reviewed_owner_permit_source_is_refused_forward_and_reverse(self):
        owner = '3f1d349e3445692e6815343e61dfe2fa7cd16a4f'
        self.assertEqual(OWNER_PERMIT_SOURCES, (owner,))
        for field in ('source', 'previous_app_source'):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'paired app-swap controller'):
                prepare(self.contract, {**self.request, field: owner})
        # The checked-in renderer of this branch is that owner-permit renderer: the marker matches real bytes.
        self.assertIn(OWNER_PERMIT_MARKER, (Path(__file__).parent / 'render-env.py').read_bytes())

    def legacy_repo(self, directory):
        """A full-history repo: base with a legacy renderer; returns (root, base)."""
        root = directory / 'graph'
        (root / 'deploy/aws/os-staging').mkdir(parents=True)
        git(root, 'init', '-q', '-b', 'fixture-only')
        git(root, 'config', 'user.name', 'Offline Fixture')
        git(root, 'config', 'user.email', 'fixture@example.invalid')
        return root, self.commit(root, b'STAGING_SECRET_KEYS = ()\n', 'legacy base')

    @staticmethod
    def commit(root, renderer, message):
        (root / RENDERER).parent.mkdir(parents=True, exist_ok=True)
        (root / RENDERER).write_bytes(renderer)
        git(root, 'add', '.')
        git(root, 'commit', '-qm', message)
        return git(root, 'rev-parse', 'HEAD').decode().strip()

    def test_legacy_graph_refuses_owner_permit_renderer_descendants_and_ancestry(self):
        with tempfile.TemporaryDirectory() as temporary:
            root, base = self.legacy_repo(Path(temporary))
            legacy = self.commit(root, b'STAGING_SECRET_KEYS = ()\n# shell fix\n', 'legacy candidate')
            check = lambda source, previous: require_legacy_graph(root, {'source': source, 'previous_app_source': previous})
            check(legacy, base)
            owner = self.commit(root, b'STAGING_SECRET_KEYS = ()\n' + OWNER_PERMIT_MARKER + b'\n', 'owner permit renderer')
            descendant = self.commit(root, (root / RENDERER).read_bytes() + b'# later\n', 'descendant')
            # Forward, reverse (rolling back from an owner app) and a descendant all need the paired controller.
            for source, previous in ((owner, base), (legacy, owner), (descendant, owner), (descendant, legacy)):
                with self.subTest(source=source, previous=previous), self.assertRaisesRegex(ValueError, 'paired app-swap controller'):
                    check(source, previous)
            # A descendant of a reviewed owner source that dropped the declaration is still refused by ancestry.
            stripped = self.commit(root, b'STAGING_SECRET_KEYS = ()\n', 'declaration removed')
            with patch('staging_candidate.OWNER_PERMIT_SOURCES', (owner,)):
                with self.assertRaisesRegex(ValueError, 'paired app-swap controller'):
                    check(stripped, legacy)
                check(legacy, base)
            # An unknown or unreadable commit, and a shallow clone, cannot prove the graph.
            with self.assertRaisesRegex(ValueError, 'Local commit unavailable: previous_app_source'):
                check(legacy, '1' * 40)
            shallow = Path(temporary) / 'shallow'
            subprocess.run(['git', 'clone', '-q', '--depth', '1', 'file://' + str(root), str(shallow)], check=True, capture_output=True)
            with self.assertRaisesRegex(ValueError, 'Shallow checkout'):
                require_legacy_graph(shallow, {'source': stripped, 'previous_app_source': stripped})

    def test_cli_binds_event_checkout_and_base_ancestry(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            root = directory / 'repo'
            root.mkdir()
            git(root, 'init', '-q', '-b', 'fixture-only')
            git(root, 'config', 'user.name', 'Offline Fixture')
            git(root, 'config', 'user.email', 'fixture@example.invalid')
            # A legacy renderer: the handoff reads both apps' renderers from local Git.
            base = self.commit(root, b'STAGING_SECRET_KEYS = ()\n', 'base')
            git(root, 'commit', '--allow-empty', '-qm', 'candidate')
            sha = git(root, 'rev-parse', 'HEAD').decode().strip()
            # A real, unrelated commit must not be accepted as the candidate base.
            git(root, 'checkout', '--orphan', 'unrelated')
            git(root, 'commit', '--allow-empty', '-qm', 'unrelated')
            unrelated = git(root, 'rev-parse', 'HEAD').decode().strip()
            git(root, 'checkout', '--detach', sha)
            contract, request = directory / 'contract.json', directory / 'request.json'
            contract.write_text(json.dumps(self.contract))
            candidate = {**self.request, 'source': sha, 'base': base, 'previous_app_source': base}

            def run(*, event_sha=sha, event_ref=self.request['ref'], base_sha=base):
                request.write_text(json.dumps({**candidate, 'base': base_sha}))
                return subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('staging_candidate.py')),
                                       str(request), '--contract', str(contract)], cwd=root, text=True,
                                      capture_output=True, env={**os.environ, 'GITHUB_SHA': event_sha,
                                                                'GITHUB_REF': event_ref})

            result = run()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(json.loads(result.stdout)['deployment_authorized'])
            for change in ({'event_sha': base}, {'event_ref': 'refs/pull/267/merge'},
                           {'base_sha': unrelated}):
                with self.subTest(change=change):
                    self.assertNotEqual(run(**change).returncode, 0)
            (root / 'untracked').write_text('not reviewed')
            self.assertIn('checkout is dirty', run().stderr)
            (root / 'untracked').unlink()
            git(root, 'checkout', '--detach', base)
            self.assertIn('GIT_SHA must equal checkout HEAD', run().stderr)


if __name__ == '__main__':
    unittest.main()
