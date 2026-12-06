#!/usr/bin/env python3
"""Offline release-registry/compact-1 cases (REGISTRY-CODEC.md). Every record and secret is synthetic, at the
registry_fixture live widths; no AWS, network or credentials. The secret transport is an in-memory double."""
import copy
import fcntl
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
# The operator directory first: `import registry_codec` (json-tool.py) must resolve to the module, never this file.
sys.path.insert(0, str(HERE.parent))
sys.path.insert(1, str(HERE))
from rebase import TOOL, RELEASE
import rebase as stage1
import registry_fixture as live
import rebase_app as app_ops
import rebase_manifest as manifest
import rollout as shared

CODEC = TOOL.codec
GOLDEN = manifest.read(HERE.parent / 'fixtures/registry-codec-compact-1.json')
RUNNING = '7' * 40
spec = importlib.util.spec_from_file_location('gc_codec_test', HERE.parent / 'registry_gc.py')
gc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gc)


def dumps(value):
    return json.dumps(value, separators=(',', ':'))


def compact_secret(records, **extra):
    """live.secret(records) with the regional registry at rest as compact-1 (everything else unchanged)."""
    outer = live.secret(records)
    outer[TOOL.KEY][TOOL.REGION]['releases'] = CODEC.encode(records)
    outer[TOOL.KEY].update(extra)
    return outer


def envelope(outer, version='v1'):
    return {'VersionId': version, 'SecretString': dumps(outer)}


def pair(record):
    return TOOL.pair({'settings': {'deployment': record}})


def identities(outer, git_sha=RUNNING):
    """Every identity an encoding change must preserve, read the way the operator reads the secret."""
    _, d = RELEASE.secret_deployment(envelope(outer))
    return {'records': d['releases'],
            'manifests': [hashlib.sha256(json.dumps(r, sort_keys=True, separators=(',', ':')).encode()).hexdigest() for r in d['releases']],
            'tuple': RELEASE.ledger_tuple(d), 'registrySha256': RELEASE.release_state(d, git_sha)['registrySha256'],
            'releasesSha256': app_ops.public_deployment(d)['releasesSha256'], 'publicDeployment': app_ops.public_deployment(d)}


def expanded_bytes(outer):
    """What render-env.py writes for the app: the map with the decoded legacy registry, compact separators."""
    return live.compact_bytes(TOOL.secret_deployments(outer)[0])


class GoldenFixtureTests(unittest.TestCase):
    def test_the_codec_under_test_is_the_operator_module(self):
        self.assertEqual(Path(CODEC.__file__).resolve(), HERE.parent / 'registry_codec.py')
        self.assertIs(RELEASE.json_tool.codec, sys.modules['registry_codec'])

    def test_golden_legacy_encodes_and_compact_decodes_byte_for_byte(self):
        self.assertEqual(dumps(CODEC.encode(GOLDEN['legacy'])), GOLDEN['compactJson'])
        self.assertEqual(dumps(CODEC.decode(GOLDEN['compact'])), GOLDEN['legacyCompactJson'])
        self.assertEqual(CODEC.decode(CODEC.encode(GOLDEN['legacy'])), GOLDEN['legacy'])
        self.assertEqual(CODEC.encode(CODEC.decode(GOLDEN['compact'])), GOLDEN['compact'])
        for record in CODEC.decode(GOLDEN['compact']):
            self.assertEqual(tuple(record), CODEC.RECORD_KEYS)
            self.assertEqual(manifest.validate(record, source=True, repository=TOOL.REPOSITORY), record)

    def test_every_golden_invalid_envelope_is_refused(self):
        self.assertEqual(len(GOLDEN['invalid']), 12)
        for name, value in GOLDEN['invalid'].items():
            with self.subTest(name=name):
                self.assertTrue(CODEC.is_envelope(value))
                with self.assertRaises(ValueError):
                    CODEC.decode(value)

    def test_envelope_detection_never_reads_an_object_as_legacy_or_empty(self):
        for value in ({}, {'codec': CODEC.CODEC}, GOLDEN['compact']):
            self.assertTrue(CODEC.is_envelope(value))
        for value in ([], GOLDEN['legacy'], None, '', CODEC.CODEC):
            self.assertFalse(CODEC.is_envelope(value))
        for value in ({}, {'codec': CODEC.CODEC}):
            with self.assertRaises(ValueError):
                CODEC.decode(value)

    def test_encoder_is_lossless_or_refuses(self):
        legacy = GOLDEN['legacy']
        def changed(index, **fields):
            records = copy.deepcopy(legacy); records[index] = dict(records[index], **fields); return records
        reordered = copy.deepcopy(legacy); reordered[1] = dict(reversed(list(reordered[1].items())))
        extra = copy.deepcopy(legacy); extra[2]['extra'] = 1
        missing = copy.deepcopy(legacy); del missing[3]['agentCommit']
        other_repo = '111111111111.dkr.ecr.ap-south-1.amazonaws.com/other'
        cases = {
            'key order': reordered, 'extra key': extra, 'missing key': missing,
            'schemaVersion true': changed(0, schemaVersion=True), 'schemaVersion float': changed(0, schemaVersion=1.0),
            'schemaVersion 2': changed(0, schemaVersion=2), 'foreign account': changed(2, accountId='111111111111'),
            'foreign namespace': changed(2, namespace='prd'), 'foreign launch template': changed(2, launchTemplateId='lt-' + 'f' * 17),
            'foreign repository': changed(1, lowerImageRef=other_repo + '@' + legacy[1]['lowerImageDigest']),
            'reference not derived': changed(1, lowerImageRef=legacy[1]['lowerImageRef'][:-1] + 'f'),
            'previous unpaired': changed(1, previousLowerImageRef=None),
            'arn not derived': changed(2, recoveryStateMachineVersionArn=legacy[2]['recoveryStateMachineVersionArn'].replace('-recovery:', '-lifecycle:')),
            'uppercase': changed(2, agentCommit=legacy[2]['agentCommit'].upper()), 'non-ascii': changed(2, recipeVersion='1.0.6٣'),
            'numeric version': changed(2, launchTemplateVersion=52), 'empty': [], 'not a list': {'records': legacy},
        }
        for name, records in cases.items():
            with self.subTest(name=name), self.assertRaises(ValueError):
                CODEC.encode(records)

    def test_decoder_has_one_canonical_form(self):
        good = GOLDEN['compact']
        def changed(**fields):
            return dict(copy.deepcopy(good), **fields)
        def record(index, position, value):
            value_ = copy.deepcopy(good); value_['records'][index][position] = value; return value_
        cases = {
            'uppercase region': changed(region='AP-south-1'), 'two delimiters': changed(repository=good['repository'] + '.amazonaws.com/x'),
            'repository uppercase': changed(repository=good['repository'].upper()), 'records object': changed(records={'0': good['records'][0]}),
            'tuple object': record(0, 0, {'ami': 1}), 'boolean element': record(1, 6, True), 'digest prefix kept': record(1, 2, 'sha256:' + 'a' * 64),
            'leading zero recipe': record(1, 1, '1.0.061'), 'null recipe': record(1, 1, None), 'null created': record(1, 9, None),
            'non-canonical time': record(1, 9, '2026-12-02T01:00:00Z'), 'arn kept': record(1, 5, 'arn:aws:states:x:41'),
        }
        for name, value in cases.items():
            with self.subTest(name=name), self.assertRaises(ValueError):
                CODEC.decode(value)


def version(n):
    return '00000000-0000-4000-8000-' + format(n, '012x')


class SecretStore:
    """In-memory Secrets Manager double with the documented version/label semantics the compact conditional commit
    uses (secret_cas): PutSecretValue moves AWSCURRENT unless VersionStages is given, ClientRequestToken is idempotent,
    UpdateSecretVersionStage fails unless RemoveFromVersionId holds the label and moves AWSPREVIOUS with AWSCURRENT.
    `race` lands an outside plain put on the second plain AWSCURRENT read."""
    def __init__(self, test, outer, lock):
        self.test, self.lock, self.calls, self.generation, self.race = test, lock, [], 1, False
        self.versions = {version(1): dumps(outer)}
        self.labels = {'AWSCURRENT': version(1)}

    @property
    def envelope(self):
        return {'VersionId': self.labels['AWSCURRENT'], 'SecretString': self.versions[self.labels['AWSCURRENT']]}

    def move(self, label, target):
        old = self.labels.get(label)
        self.labels[label] = target
        if label == 'AWSCURRENT' and old is not None and old != target:
            self.labels['AWSPREVIOUS'] = old

    def outside_put(self, value):
        self.generation += 1
        self.versions[version(self.generation)] = value
        self.move('AWSCURRENT', version(self.generation))

    def stages(self, version_id):
        return sorted(label for label, holder in self.labels.items() if holder == version_id)

    def __call__(self, args, payload=None, lock_fd=None):
        self.test.assertIsNotNone(lock_fd)
        with open(self.lock, 'r+') as handle:  # the real flock is held across reads, the put and the readback
            with self.test.assertRaises(BlockingIOError):
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.calls.append(args[0])
        flag = lambda name: args[args.index(name) + 1] if name in args else None
        fail = ValueError('Secrets Manager command failed (details suppressed)')
        if args[0] == 'put-secret-value':
            request = json.loads(payload)
            self.test.assertEqual(request['SecretId'], TOOL.SECRET)
            token = request.get('ClientRequestToken')
            if token is None:
                self.generation += 1; token = version(self.generation)
            if token in self.versions and self.versions[token] != request['SecretString']:
                raise fail
            self.versions[token] = request['SecretString']
            for label in request.get('VersionStages', ['AWSCURRENT']):
                self.move(label, token)
            return {'VersionId': token}
        if args[0] == 'describe-secret':
            return {'VersionIdsToStages': {v: self.stages(v) for v in self.versions if self.stages(v)}}
        if args[0] == 'update-secret-version-stage':
            label, move, remove = flag('--version-stage'), flag('--move-to-version-id'), flag('--remove-from-version-id')
            holder = self.labels.get(label)
            if (holder is not None and holder != move and remove != holder) or (move is not None and move not in self.versions):
                raise fail
            if move is None:
                del self.labels[label]
            else:
                self.move(label, move)
            return {}
        version_id, stage = flag('--version-id'), flag('--version-stage')
        if version_id is None and stage is None:
            if self.race and self.calls.count('get-secret-value') == 2:
                self.outside_put(self.versions[self.labels['AWSCURRENT']].replace('"EZIL_AWS_KILL_SWITCH":"1"', '"EZIL_AWS_KILL_SWITCH":"1","RACED":"1"'))
            version_id = self.labels['AWSCURRENT']
        elif version_id is None:
            version_id = self.labels.get(stage)
        if version_id not in self.versions:
            raise fail
        return {'VersionId': version_id, 'SecretString': self.versions[version_id], 'VersionStages': self.stages(version_id)}


class ConversionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.lock = Path(self.temp.name) / 'app-secret.lock'
        self.addCleanup(patch.stopall)
        patch.object(TOOL, 'APP_SECRET_LOCK', str(self.lock)).start()
        self.renderer = []

    def require_renderer(self, sha):
        self.renderer.append(sha)

    def cli(self, outer, encoding, apply=True, race=False, sha=RUNNING, store=None, **options):
        self.store = store or SecretStore(self, outer, self.lock); self.store.race = race
        output = io.StringIO()
        with patch.object(TOOL, 'secret_aws', self.store), patch('sys.stdout', output):
            TOOL.registry_encoding(encoding, sha, apply, self.require_renderer, fence=lambda: None, **options)
        return self.store, output.getvalue()

    def assert_nonsecret(self, output):
        # Sizes and hashes only: one JSON line of integers, the encoding name and 64-hex hashes, then one fixed line.
        first, *rest = output.splitlines()
        report = json.loads(first)
        self.assertEqual(set(report), {'encoding', 'records', 'secretBytes', 'expandedMapBytes', 'registrySha256', 'releasesSha256'})
        self.assertIn(report['encoding'], ('compact', 'legacy'))
        self.assertTrue(all(type(v) is int for v in (report['records'], report['expandedMapBytes'], *report['secretBytes'].values())))
        self.assertTrue(all(re.fullmatch(r'[0-9a-f]{64}', report[k]) for k in ('registrySha256', 'releasesSha256')))
        self.assertEqual(len(rest), 1)
        self.assertIn(rest[0], ('Registry encoding compact written and verified', 'Registry encoding legacy written and verified',
                                'Registry encoding legacy restored as the exact previous version and verified',
                                'Registry already compact; no write', 'Registry already legacy; no write',
                                'DRY RUN: registry encoding change verified under the app-secret lock; add --apply to write'))

    def test_forty_eight_record_legacy_secret_converts_to_compact_with_every_identity_unchanged(self):
        records = live.history(48)
        legacy = live.secret(records)
        self.assertEqual(live.compact_bytes(legacy), 65480)
        converted, before, after = TOOL.convert_registry_encoding(legacy, 'compact', lambda: self.require_renderer(RUNNING))
        self.assertEqual(self.renderer, [RUNNING])
        self.assertEqual(before, after)
        stored = converted[TOOL.KEY][TOOL.REGION]['releases']
        self.assertEqual(stored['codec'], CODEC.CODEC)
        self.assertEqual(CODEC.decode(stored), records)
        self.assertEqual(identities(converted), identities(legacy))
        self.assertEqual(identities(converted)['records'], records)
        # Every other byte of the secret, including key order, is unchanged.
        self.assertEqual(list(converted[TOOL.KEY][TOOL.REGION]), list(legacy[TOOL.KEY][TOOL.REGION]))
        self.assertEqual({k: v for k, v in converted[TOOL.KEY][TOOL.REGION].items() if k != 'releases'},
                         {k: v for k, v in legacy[TOOL.KEY][TOOL.REGION].items() if k != 'releases'})
        self.assertEqual({k: v for k, v in converted.items() if k != TOOL.KEY}, {k: v for k, v in legacy.items() if k != TOOL.KEY})
        # Measured at registry_fixture live widths.
        self.assertEqual((live.compact_bytes(converted), live.compact_bytes(stored), expanded_bytes(converted)), (18814, 12519, 60242))
        self.assertEqual(expanded_bytes(converted), live.compact_bytes(legacy[TOOL.KEY]))
        # An encoding-only write is no ledger drift: VersionId is evidence, the decoded state is identity.
        _, legacy_d = RELEASE.secret_deployment(envelope(legacy))
        _, compact_d = RELEASE.secret_deployment(envelope(converted, 'v2'))
        entry = {'generation': 1, 'planSha256': '0' * 64, 'operation': 'promote-canary', 'state': 'completed',
                 **RELEASE.observed_state({'VersionId': 'v1'}, legacy_d, RUNNING)}
        RELEASE.ledger_drift({'schemaVersion': 1, 'entries': [entry]}, {'VersionId': 'v2'}, compact_d)
        self.assertEqual(compact_d, legacy_d)
        # Back to legacy: the exact original SecretString bytes.
        back, _, _ = TOOL.convert_registry_encoding(converted, 'legacy')
        self.assertEqual(dumps(back), dumps(legacy))
        self.assertEqual(self.renderer, [RUNNING])

    def test_cli_converts_both_directions_under_the_lock_and_prints_only_sizes_and_hashes(self):
        legacy = live.secret(live.history(48))
        store, output = self.cli(legacy, 'compact')
        # The provider-side conditional commit: one non-current candidate, then AWSCURRENT moved from the exact prior.
        self.assertEqual(store.calls.count('put-secret-value'), 1)
        self.assertLess(store.calls.index('put-secret-value'), store.calls.index('update-secret-version-stage'))
        self.assertEqual((store.labels['AWSPREVIOUS'], set(store.labels)), (version(1), {'AWSCURRENT', 'AWSPREVIOUS'}))
        self.assertTrue(TOOL.secret_cas.committed_by_protocol(store.envelope, version(1)))
        self.assertEqual(self.renderer, [RUNNING])
        compact = manifest.loads(store.envelope['SecretString'])
        self.assertEqual(identities(compact), identities(legacy))
        self.assertTrue(TOOL.registry_compact(compact))
        report = json.loads(output.splitlines()[0])
        self.assertEqual(report, {'encoding': 'compact', 'records': 48, 'secretBytes': {'before': 65480, 'after': 18814},
                                  'expandedMapBytes': 60242, 'registrySha256': identities(legacy)['registrySha256'],
                                  'releasesSha256': identities(legacy)['releasesSha256']})
        self.assert_nonsecret(output)
        store, output = self.cli(compact, 'legacy')
        self.assertEqual(store.calls.count('put-secret-value'), 1)
        self.assertEqual(store.envelope['SecretString'], dumps(legacy))  # byte-identical to the original
        self.assertEqual(self.renderer, [RUNNING])  # the legacy direction needs no renderer
        self.assert_nonsecret(output)

    def test_cli_dry_run_and_same_encoding_never_write(self):
        legacy = live.secret(live.history(48))
        store, output = self.cli(legacy, 'compact', apply=False)
        self.assertEqual(store.calls, ['get-secret-value'])
        self.assertIn('DRY RUN', output); self.assert_nonsecret(output)
        for outer, encoding in ((legacy, 'legacy'), (compact_secret(live.history(48)), 'compact')):
            store, output = self.cli(outer, encoding)
            self.assertEqual(store.calls, ['get-secret-value'])
            self.assertIn('no write', output); self.assert_nonsecret(output)

    def test_legacy_forty_ninth_append_is_still_refused_by_the_byte_check(self):
        records = live.history(49)
        legacy = live.secret(records[:48])
        before, after = pair(records[47]), pair(records[48])
        frozen = envelope(legacy)
        with self.assertRaisesRegex(ValueError, '^' + re.escape(TOOL.LEGACY_REGISTRY_FULL) + '$'):
            TOOL.edit_release_secret(copy.deepcopy(frozen), before, after, [records[47], records[48]])
        self.assertEqual(live.compact_bytes(live.secret(records)), 66713)

    def test_the_conversion_hint_appears_only_when_the_compact_form_would_fit(self):
        records = live.history(49)
        before, after = pair(records[47]), pair(records[48])
        # The compact 49-record secret is 19,069 bytes: padding of 46,467 bytes still fits it; 46,468 does not.
        for pad, message in ((46467, '^' + re.escape(TOOL.LEGACY_REGISTRY_FULL) + '$'),
                             (46468, '^app SecretString exceeds Secrets Manager 65536-byte limit$')):
            outer = live.secret(records[:48]); outer['PAD'] += 'x' * pad
            with self.subTest(pad=pad), self.assertRaisesRegex(ValueError, message):
                TOOL.edit_release_secret(envelope(outer), before, after, [records[47], records[48]])
        self.assertEqual(live.compact_bytes(compact_secret(records)) + 46467, 65536)

    def test_forty_nine_compact_records_cannot_be_converted_to_legacy(self):
        compact = compact_secret(live.history(49))
        self.assertEqual(live.compact_bytes(live.secret(live.history(49))), 66713)
        with self.assertRaisesRegex(ValueError, '^' + re.escape(TOOL.LEGACY_ENCODING_TOO_LARGE) + '$'):
            TOOL.convert_registry_encoding(compact, 'legacy')
        with self.assertRaisesRegex(ValueError, re.escape(TOOL.LEGACY_ENCODING_TOO_LARGE)):
            self.cli(compact, 'legacy')
        self.assertEqual(self.store.calls, ['get-secret-value'])
        self.assertEqual(self.store.envelope['SecretString'], dumps(compact))

    def test_conversion_refuses_unrepresentable_records_and_string_maps(self):
        records = live.history(48)
        reordered = copy.deepcopy(records); reordered[5] = dict(reversed(list(reordered[5].items())))
        outer = live.secret(records); outer[TOOL.KEY][TOOL.REGION]['releases'] = reordered
        with self.assertRaisesRegex(ValueError, 'not losslessly representable'):
            TOOL.convert_registry_encoding(outer, 'compact', lambda: None)
        foreign = copy.deepcopy(records)
        foreign[7]['lowerImageRef'] = foreign[7]['lowerImageRef'].replace('452630323510.dkr', '111111111111.dkr')
        outer = live.secret(records); outer[TOOL.KEY][TOOL.REGION]['releases'] = foreign
        with self.assertRaises(ValueError):  # the registry validator refuses it first
            TOOL.convert_registry_encoding(outer, 'compact', lambda: None)
        with self.assertRaisesRegex(ValueError, 'not losslessly representable'):
            CODEC.encode(foreign)  # and the codec alone refuses it too
        string_map = live.secret(records); string_map[TOOL.KEY] = dumps(string_map[TOOL.KEY])
        with self.assertRaisesRegex(ValueError, 'native-object deployment map'):
            TOOL.convert_registry_encoding(string_map, 'compact', lambda: None)
        nested = live.secret(records); nested[TOOL.KEY][TOOL.REGION]['releases'] = CODEC.encode(records)
        nested[TOOL.KEY] = dumps(nested[TOOL.KEY])
        with self.assertRaisesRegex(ValueError, 'native-object deployment map'):
            TOOL.secret_deployments(nested)

    def test_compact_conversion_requires_the_running_app_renderer(self):
        legacy = live.secret(live.history(48))
        with self.assertRaisesRegex(ValueError, 'running-app-sha'):
            TOOL.convert_registry_encoding(legacy, 'compact')
        def refuse():
            raise ValueError('target app renderer cannot expand the compact release registry')
        with self.assertRaisesRegex(ValueError, 'renderer cannot expand'):
            TOOL.convert_registry_encoding(legacy, 'compact', refuse)
        store = SecretStore(self, legacy, self.lock)
        patch.object(TOOL, 'secret_aws', store).start()
        for sha in (None, 'e' * 39, 'E' * 40):
            with self.subTest(sha=sha), self.assertRaisesRegex(ValueError, 'running-app-sha'):
                TOOL.registry_encoding('compact', sha, True, self.require_renderer)
        self.assertEqual(store.calls, [])  # refused before the secret is read

    def test_version_change_during_conversion_refuses_before_put(self):
        legacy = live.secret(live.history(48))
        with self.assertRaisesRegex(ValueError, '^secret changed before conditional commit; outside write preserved$'):
            self.cli(legacy, 'compact', race=True)
        self.assertNotIn('put-secret-value', self.store.calls)
        # The outside write stays current; the original stays AWSPREVIOUS; nothing of ours was staged.
        self.assertIn('"RACED":"1"', self.store.envelope['SecretString'])
        self.assertEqual((self.store.labels['AWSPREVIOUS'], self.store.versions[version(1)]), (version(1), dumps(legacy)))

    def test_cli_operation_wiring_uses_the_release_tool_renderer_check(self):
        legacy = live.secret(live.history(48))
        self.store = SecretStore(self, legacy, self.lock)
        patch.object(TOOL, 'secret_aws', self.store).start()
        with self.assertRaisesRegex(ValueError, 'running-app-sha'):
            TOOL.main(['secret-registry-encoding', 'compact'])
        self.assertEqual(self.store.calls, [])
        seen = []
        fake = type(sys)('rebase_release')
        fake.require_closed_window = lambda: seen.append('window')
        fake.bind_running_app = lambda sha, tag, directory, count: seen.append((sha, tag, directory, count))
        output = io.StringIO()
        with patch.dict(sys.modules, {'rebase_release': fake}), patch('sys.stdout', output):
            TOOL.main(['secret-registry-encoding', 'compact', '--running-app-sha', RUNNING, '--running-app-tag', 'stage-app',
                       '--evidence-dir', '/evidence'])
        # The window fence runs before the secret read; the running build is bound to the observed count (dry run).
        self.assertEqual((seen, self.store.calls), (['window', (RUNNING, 'stage-app', '/evidence', 48)], ['get-secret-value']))
        self.assert_nonsecret(output.getvalue())
        # Unpatched, the deferred import resolves the operator's own rebase_release and its probe binding.
        import rebase_release
        self.assertEqual(Path(rebase_release.__file__).resolve(), HERE.parent / 'rebase_release.py')
        for name in ('require_renderer_codec', 'bind_running_app', 'require_closed_window'):
            self.assertEqual(getattr(rebase_release, name).__code__.co_code, getattr(RELEASE, name).__code__.co_code)

    def test_readback_mismatch_after_put_is_refused(self):
        legacy = live.secret(live.history(48))
        store = SecretStore(self, legacy, self.lock)
        real = store.__call__
        def tamper(args, payload=None, lock_fd=None):
            result = real(args, payload, lock_fd)
            if args[0] == 'get-secret-value' and store.calls.count('put-secret-value'):
                result = dict(result, SecretString=dumps(legacy))
            return result
        patch.object(TOOL, 'secret_aws', tamper).start()
        with patch('sys.stdout', io.StringIO()), self.assertRaisesRegex(ValueError, 'candidate readback mismatch'):
            TOOL.registry_encoding('compact', RUNNING, True, self.require_renderer, fence=lambda: None)
        self.assertEqual(store.labels['AWSCURRENT'], version(1))  # the candidate never became current
        self.assertNotIn('update-secret-version-stage', store.calls)

    # ---- publisher release blockers -------------------------------------------------------------------------------
    def test_encoding_change_needs_a_closed_gate_and_window_and_is_staging_only(self):
        legacy = live.secret(live.history(48))
        opened = copy.deepcopy(legacy); opened['EZIL_AWS_KILL_SWITCH'] = '0'
        with self.assertRaisesRegex(ValueError, 'admission must remain gated'):
            self.cli(opened, 'compact')
        self.assertNotIn('put-secret-value', self.store.calls)
        def window():
            raise ValueError('release window open: a ledger operation is pending')
        store = SecretStore(self, legacy, self.lock)
        with patch.object(TOOL, 'secret_aws', store), self.assertRaisesRegex(ValueError, 'window open'):
            TOOL.registry_encoding('compact', RUNNING, True, self.require_renderer, fence=window)
        self.assertEqual(store.calls, [])  # refused before the secret is read
        self.addCleanup(TOOL.use_namespace, 'mum')
        TOOL.use_namespace('prd')
        for encoding in ('compact', 'legacy'):
            with self.subTest(encoding=encoding), patch.object(TOOL, 'secret_aws', store), \
                    self.assertRaisesRegex(ValueError, re.escape(TOOL.COMPACT_STAGING_ONLY)):
                TOOL.registry_encoding(encoding, RUNNING, True, self.require_renderer, fence=lambda: None)
        self.assertEqual(store.calls, [])

    def test_restore_exact_returns_the_original_version_only_when_nothing_would_be_lost(self):
        legacy = live.secret(live.history(48))
        store, _ = self.cli(legacy, 'compact')
        compaction = store.labels['AWSCURRENT']
        # Pre-append rollback: the exact original version (same VersionId, same bytes) is current again.
        _, output = self.cli(None, 'legacy', store=store, restore_exact=version(1))
        self.assertEqual(store.labels['AWSCURRENT'], version(1))
        self.assertEqual(store.envelope['SecretString'], dumps(legacy))
        self.assertEqual(store.labels['AWSPREVIOUS'], compaction)
        self.assertIn('restored as the exact previous version', output); self.assert_nonsecret(output)

    def test_restore_exact_never_drops_a_later_change_or_substitutes_other_bytes(self):
        legacy = live.secret(live.history(48))
        # (a) A later approved change after the compaction (a gate flip written while compact): refused, nothing moves.
        store, _ = self.cli(legacy, 'compact')
        later = manifest.loads(store.envelope['SecretString']); later['GATE_NOTE'] = 'later-approved'
        store.outside_put(dumps(later))
        frozen = (dict(store.labels), dict(store.versions))
        with self.assertRaisesRegex(ValueError, 'exact restore refused: not AWSPREVIOUS'):
            self.cli(None, 'legacy', store=store, restore_exact=version(1))
        self.assertEqual((dict(store.labels), dict(store.versions)), frozen)
        # The plain legacy direction keeps that later change in a new legacy version instead.
        self.cli(None, 'legacy', store=store)
        restored = manifest.loads(store.envelope['SecretString'])
        self.assertEqual((restored['GATE_NOTE'], restored[TOOL.KEY]), ('later-approved', legacy[TOOL.KEY]))
        # (b) AWSCURRENT compact but not this protocol's compaction of the original: refused.
        store = SecretStore(self, legacy, self.lock); store.outside_put(dumps(compact_secret(live.history(48))))
        with self.assertRaisesRegex(ValueError, 'exact restore refused: AWSCURRENT is not the compaction of it'):
            self.cli(None, 'legacy', store=store, restore_exact=version(1))
        # (c) The original's bytes differ from the current secret's legacy form (other separators): refused, no substitute.
        store = SecretStore(self, legacy, self.lock); store.versions[version(1)] = json.dumps(legacy)
        self.cli(None, 'compact', store=store)
        with self.assertRaisesRegex(ValueError, 'exact restore refused: its bytes differ'):
            self.cli(None, 'legacy', store=store, restore_exact=version(1))
        self.assertTrue(TOOL.registry_compact(manifest.loads(store.envelope['SecretString'])))
        with self.assertRaisesRegex(ValueError, 'legacy direction only'):
            self.cli(None, 'compact', store=store, restore_exact=version(1))

    def test_production_keeps_the_forty_eight_record_rule_and_refuses_compact(self):
        self.addCleanup(TOOL.use_namespace, 'mum')
        def records_for(count):
            out = []
            for record in live.history(count):
                record = json.loads(dumps(record).replace('ezil-mum-', 'ezil-' + TOOL.NAMESPACE + '-'))
                record.update(namespace=TOOL.NAMESPACE, launchTemplateId=TOOL.LAUNCH_TEMPLATE,
                              lowerImageRef=TOOL.REPOSITORY + '@' + record['lowerImageDigest'],
                              previousLowerImageRef=TOOL.REPOSITORY + '@' + record['previousLowerImageDigest'])
                out.append(record)
            return out
        def secret_for(records):  # no pad: the 49-record legacy map fits the byte limits, so only the count decides
            d = dict(live.deployment(records), namespace=TOOL.NAMESPACE, launchTemplateId=TOOL.LAUNCH_TEMPLATE)
            return {'EZIL_AWS_KILL_SWITCH': '1', TOOL.KEY: {TOOL.REGION: d}}
        for namespace, accepted in (('mum', True), ('prd', False)):
            TOOL.use_namespace(namespace)
            records = records_for(49)
            outer = secret_for(records[:48])
            self.assertLessEqual(live.compact_bytes(secret_for(records)), 65536)
            with self.subTest(namespace=namespace):
                if accepted:
                    updated = TOOL.edit_release_secret(envelope(outer), pair(records[47]), pair(records[47]), [records[48]])
                    self.assertEqual(len(updated[TOOL.KEY][TOOL.REGION]['releases']), 49)
                else:
                    with self.assertRaisesRegex(ValueError, 'release registry full'):
                        TOOL.edit_release_secret(envelope(outer), pair(records[47]), pair(records[47]), [records[48]])
                    compact = copy.deepcopy(outer); compact[TOOL.KEY][TOOL.REGION]['releases'] = CODEC.encode(records[:48])
                    with self.assertRaisesRegex(ValueError, re.escape(TOOL.COMPACT_STAGING_ONLY)):
                        TOOL.secret_deployments(compact)
                    with self.assertRaisesRegex(ValueError, re.escape(TOOL.COMPACT_STAGING_ONLY)):
                        TOOL.conditional_commit(lambda *a, **k: self.fail('no provider call'), envelope(outer, version(1)), compact)
        self.assertEqual((TOOL.ACTIVE_REGISTRY_CAPACITY, TOOL.PRODUCTION_REGISTRY_CAPACITY), (52, 48))


class CompactPromotionTests(unittest.TestCase):
    """The promote write path on a compact secret, at registry_fixture widths (tests/rollout.py tuple pairs)."""

    def test_forty_ninth_record_promotes_and_rolls_back_on_the_compact_secret(self):
        records = live.history(49)
        outer = compact_secret(records[:48])
        before, after = pair(records[47]), pair(records[48])
        promoted = TOOL.edit_release_secret(envelope(outer), before, after, [records[47], records[48]])
        rolled = TOOL.edit_release_secret(envelope(promoted), after, before, [records[47]])
        for value, expected in ((promoted, after), (rolled, before)):
            stored = value[TOOL.KEY][TOOL.REGION]['releases']
            self.assertTrue(CODEC.is_envelope(stored))  # the encoding stays compact
            self.assertEqual(CODEC.decode(stored), live.history(49))  # all 49 records kept, in order
            _, d = RELEASE.secret_deployment(envelope(value))
            self.assertEqual(d['releases'], live.history(49))
            self.assertEqual(pair(d), expected)
            self.assertEqual({k: v for k, v in value.items() if k != TOOL.KEY}, {k: v for k, v in outer.items() if k != TOOL.KEY})
            readback = {'gitSha': '0' * 40, 'killSwitch': '1', 'deployment': app_ops.public_deployment(d), 'readerCapacity': 52}
            self.assertEqual(live.compact_bytes(readback), live.LIVE_READBACK_BYTES)
            # Measured: secret 19,069 bytes, expanded map 61,475 bytes; both under 65,536.
            self.assertEqual((live.compact_bytes(value), expanded_bytes(value)), (19069, 61475))
        self.assertEqual(identities(promoted)['records'], identities(rolled)['records'])
        self.assertEqual(pair(TOOL.secret_deployments(rolled)[0][TOOL.REGION]), before)

    def test_fifty_two_compact_records_fit_fifty_three_refused_and_the_expanded_map_bounds_below_the_count(self):
        records = live.history(53)
        grown = TOOL.edit_release_secret(envelope(compact_secret(records[:51])), pair(records[50]), pair(records[51]), [records[50], records[51]])
        self.assertEqual(CODEC.decode(grown[TOOL.KEY][TOOL.REGION]['releases']), records[:52])
        self.assertEqual((live.compact_bytes(grown), expanded_bytes(grown)), (19834, 65174))
        full = envelope(compact_secret(records[:52])); frozen = copy.deepcopy(full)
        with self.assertRaisesRegex(ValueError, 'registry full'):
            TOOL.edit_release_secret(full, pair(records[51]), pair(records[52]), [records[51], records[52]])
        self.assertEqual(full, frozen)
        # A wider non-registry map entry: the compact secret fits easily, the rendered legacy map does not.
        padded = compact_secret(records[:48], other={'pad': 'x' * 4500})
        self.assertEqual((live.compact_bytes(padded), expanded_bytes(padded)), (23333, 64761))  # 49 records: 65,994
        with self.assertRaisesRegex(ValueError, '^' + re.escape(TOOL.EXPANDED_REGISTRY_FULL) + '$'):
            TOOL.edit_release_secret(envelope(padded), pair(records[47]), pair(records[48]), [records[47], records[48]])
        self.assertLess(49, TOOL.ACTIVE_REGISTRY_CAPACITY)

    def test_expanded_map_boundary_is_the_compose_line_bound(self):
        # Docker Compose format:raw refuses an app.env line >= 65,536 bytes: the rendered value may be at most 65,504.
        self.assertEqual(TOOL.APP_DEPLOYMENTS_BYTES, 65536 - len('EZIL_AWS_LIFECYCLE_DEPLOYMENTS=') - 1)
        records = live.history(49)
        base = expanded_bytes(compact_secret(records, other={'pad': ''}))
        for size, accepted in ((65504, True), (65505, False)):
            outer = compact_secret(records, other={'pad': 'x' * (size - base)})
            self.assertEqual(expanded_bytes(outer), size)
            with self.subTest(size=size):
                if accepted:
                    TOOL.edit_release_secret(envelope(outer), pair(records[48]), pair(records[48]), [])
                else:
                    with self.assertRaisesRegex(ValueError, '^' + re.escape(TOOL.EXPANDED_REGISTRY_FULL) + '$'):
                        TOOL.edit_release_secret(envelope(outer), pair(records[48]), pair(records[48]), [])

    def test_compact_registry_fails_closed_on_malformed_envelopes_and_immutable_rewrites(self):
        records = live.history(48)
        for name in ('unknown-envelope-field', 'envelope-key-order', 'uppercase-digest', 'unknown-codec'):
            outer = live.secret(records); outer[TOOL.KEY][TOOL.REGION]['releases'] = GOLDEN['invalid'][name]
            raw = envelope(outer); frozen = copy.deepcopy(raw)
            with self.subTest(name=name):
                for read in (lambda: RELEASE.secret_deployment(raw), lambda: TOOL.registry_compact(outer),
                             lambda: TOOL.edit_release_secret(raw, pair(records[47]), pair(records[47]), []),
                             lambda: TOOL.edit_secret(raw, pair(records[47]), pair(records[47])),
                             lambda: TOOL.convert_registry_encoding(outer, 'legacy')):
                    with self.assertRaises(ValueError):
                        read()
                self.assertEqual(raw, frozen)
        outer = compact_secret(records); raw = envelope(outer); frozen = copy.deepcopy(raw)
        for incoming, message in (([dict(records[10], agentCommit='f' * 40)], 'immutable release pair rewrite refused'),
                                  ([dict(reversed(list(records[10].items())))], None),
                                  ([dict(reversed(list(live.record(60).items())))], 'not losslessly representable')):
            with self.subTest(message=message):
                if message is None:  # the same record in another key order is already retained: no change
                    self.assertEqual(TOOL.edit_release_secret(raw, pair(records[47]), pair(records[47]), incoming), outer)
                    continue
                with self.assertRaisesRegex(ValueError, message):
                    TOOL.edit_release_secret(raw, pair(records[47]), pair(records[47]), incoming)
        self.assertEqual(raw, frozen)
        # Config views stay legacy: the shared validator refuses an envelope in a config deployment.
        with self.assertRaisesRegex(ValueError, 'invalid release registry'):
            TOOL.pair({'settings': {'deployment': dict(records[47], releases=CODEC.encode(records))}})


class RendererCodecTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name) / 'repo'
        self.git('init', '-q', str(self.repo), cwd=self.temp.name)
        self.git('config', 'user.email', 'test@example.invalid'); self.git('config', 'user.name', 'test')

    def git(self, *args, cwd=None):
        command = ['git', '-C', str(cwd or self.repo), *args]
        return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, text):
        path = self.repo / RELEASE.RENDERER_SOURCE
        path.parent.mkdir(parents=True, exist_ok=True)
        if text is None:
            path.unlink(missing_ok=True); (self.repo / 'other.txt').write_text(str(len(list(self.repo.iterdir()))))
        else:
            path.write_text('#!/usr/bin/env python3\nimport json\n' + text + 'LIFECYCLE_DEPLOYMENTS_KEY = "x"\n')
        self.git('add', '-A'); self.git('commit', '-qm', 'case')
        return self.git('rev-parse', 'HEAD')

    def test_requires_exactly_one_reviewed_declaration_at_the_exact_commit(self):
        line = 'RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)\n'
        good = self.commit(line)
        self.assertRegex(RELEASE.require_renderer_codec(good, self.repo), r'^[0-9a-f]{40}$')
        refusals = {
            'missing': self.commit(''), 'duplicated': self.commit(line + line),
            'reassigned': self.commit(line + 'RELEASE_REGISTRY_CODECS = ()\n'),
            'other codec': self.commit('RELEASE_REGISTRY_CODECS = ("release-registry/compact-2",)\n'),
            'extra codec': self.commit('RELEASE_REGISTRY_CODECS = ("release-registry/compact-1", "x")\n'),
            'spacing': self.commit('RELEASE_REGISTRY_CODECS = ( "release-registry/compact-1",)\n'),
            'crlf': self.commit(line.replace('\n', '\r\n')), 'absent file': self.commit(None),
        }
        for name, sha in refusals.items():
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'renderer'):
                RELEASE.require_renderer_codec(sha, self.repo)
        for sha in ('e' * 40, good[:12], good.upper(), None):
            with self.subTest(sha=sha), self.assertRaisesRegex(ValueError, 'renderer codec unknown'):
                RELEASE.require_renderer_codec(sha, self.repo)
        # The declaration is read at the operator-supplied commit, never from the working tree.
        self.assertRegex(RELEASE.require_renderer_codec(good, self.repo), r'^[0-9a-f]{40}$')


class GcTests(unittest.TestCase):
    def test_legacy_gc_refuses_a_compact_registry_before_any_write(self):
        records = live.history(20)
        outer = compact_secret(records)
        _, d = gc.release.secret_deployment(envelope(outer))
        snapshot = {'VersionId': 'v1', 'deployment': d}
        after = dict(copy.deepcopy(d), releases=[r for r in d['releases'] if r != records[3]])
        with self.assertRaisesRegex(ValueError, 'GC refuses a release-registry/compact-1 registry'):
            gc.edit(envelope(outer), snapshot, after)
        # The same snapshot on the legacy secret is an ordinary one-record GC edit (it stays legacy).
        updated = gc.edit(envelope(live.secret(records)), snapshot, after)
        self.assertEqual(updated[TOOL.KEY][TOOL.REGION]['releases'], after['releases'])
        # main and commit reach edit() before the first directory, backup, ledger or secret write.
        source = (HERE.parent / 'registry_gc.py').read_text()
        main = source[source.index('def main('):]
        self.assertLess(main.index('edit(live, snapshot, after)'), main.index('directory.mkdir('))
        commit = source[source.index('def commit('):source.index('def verify_reconciliation(')]
        self.assertLess(commit.index('updated = edit(before, snapshot, after)'), commit.index('begin_operation('))
        self.assertLess(commit.index('updated = edit(before, snapshot, after)'), commit.index("transport('put'"))


class StagingOnlyCapacityTests(unittest.TestCase):
    """The 52-record limit is staging (mum) only: production source checks and build labels keep the existing 48."""

    def setUp(self):
        self.addCleanup(TOOL.use_namespace, 'mum'); self.addCleanup(RELEASE.json_tool.use_namespace, 'mum')
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        git = lambda *args: subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True, text=True).stdout.strip()
        git('init', '-q'); git('config', 'user.email', 'synthetic@example.invalid'); git('config', 'user.name', 'synthetic')
        source = self.repo / RELEASE.CAPACITY_SOURCE
        source.parent.mkdir(parents=True)
        source.write_text((HERE.parents[3] / RELEASE.CAPACITY_SOURCE).read_text())
        git('add', '.'); git('commit', '-qm', 'this source')
        self.head = git('rev-parse', 'HEAD')
        source.write_text('export const REBASE_RELEASE_REGISTRY_CAPACITY = 48;\n')  # an older single-limit source (c47db3b5)
        git('commit', '-qam', 'older source')
        self.older = git('rev-parse', 'HEAD')

    def test_source_reader_capacity_is_per_namespace(self):
        self.assertEqual(RELEASE.source_reader_capacity(self.head, self.repo)[0], 52)
        self.assertEqual(RELEASE.source_reader_capacity(self.older, self.repo)[0], 48)
        RELEASE.json_tool.use_namespace('prd')
        self.assertEqual(RELEASE.source_reader_capacity(self.head, self.repo)[0], 48)
        self.assertEqual(RELEASE.source_reader_capacity(self.older, self.repo)[0], 48)

    def test_build_label_is_per_environment(self):
        deploy = (HERE.parents[1] / 'os-staging/deploy.sh').read_text()
        program = re.search(r"<<'PY'\n(import re, sys\nsource = .*?)\nPY\n", deploy, re.S).group(1)
        path = HERE.parents[3] / RELEASE.CAPACITY_SOURCE
        label = lambda *environment: subprocess.run([sys.executable, '-', str(path), *environment], input=program,
                                                    capture_output=True, text=True, timeout=30).stdout
        self.assertEqual((label(), label('staging'), label('production')), ('52\n', '52\n', '48\n'))


class InspectTests(unittest.TestCase):
    """registry_inspect.py: the publisher's no-secret readback prints invariants only and agrees across encodings."""

    def run_inspect(self, secret_string):
        done = subprocess.run([sys.executable, '-I', str(HERE.parent / 'registry_inspect.py')], input=secret_string,
                              capture_output=True, text=True, timeout=60)
        return done.returncode, json.loads(done.stdout)

    def test_encodings_agree_and_nothing_secret_is_printed(self):
        legacy = live.secret(live.history(48))
        rc_legacy, a = self.run_inspect(dumps(legacy))
        rc_compact, b = self.run_inspect(dumps(compact_secret(live.history(48))))
        self.assertEqual((rc_legacy, rc_compact, a['ok'], b['ok']), (0, 0, True, True))
        same = ('records', 'expandedValueBytes', 'appEnvLineBytes', 'registrySha256', 'releasesSha256', 'recordDigestsSha256',
                'lastRecordSha256', 'deployedTupleMatches')
        self.assertEqual({k: a[k] for k in same}, {k: b[k] for k in same})
        self.assertEqual((a['encoding'], b['encoding'], a['secretBytes'], b['secretBytes']),
                         ('legacy', 'release-registry/compact-1', 65480, 18814))
        self.assertEqual((a['registrySha256'], a['releasesSha256']), (identities(legacy)['registrySha256'], identities(legacy)['releasesSha256']))
        for text in (json.dumps(a), json.dumps(b)):
            self.assertNotRegex(text, r'sha256:|arn:|ami-|lt-|dkr\.ecr|' + TOOL.ACCOUNT)
        _, c = self.run_inspect(dumps(compact_secret(live.history(49))))
        self.assertEqual((c['ok'], c['records'], c['secretBytes'], c['expandedValueBytes'], c['appEnvLineBytes']),
                         (True, 49, 19069, 61475, 61506))

    def test_refusals_and_failed_invariants_exit_nonzero(self):
        records = live.history(49)
        over = compact_secret(records, other={'pad': 'x' * (65505 - expanded_bytes(compact_secret(records, other={'pad': ''})))})
        rc, report = self.run_inspect(dumps(over))
        self.assertEqual((rc, report['ok'], report['withinLimits'], report['expandedValueBytes']), (1, False, False, 65505))
        opened = compact_secret(records); opened['EZIL_AWS_KILL_SWITCH'] = '0'
        self.assertEqual(self.run_inspect(dumps(opened))[0], 1)
        duplicate = dumps(compact_secret(records)).replace('"records":[', '"records":[],"records":[', 1)
        self.assertEqual(self.run_inspect(duplicate), (1, {'ok': False, 'error': 'registry unreadable or refused (details suppressed)'}))
        self.assertEqual(self.run_inspect('{'), (1, {'ok': False, 'error': 'registry unreadable or refused (details suppressed)'}))


class RunningAppBindingTests(unittest.TestCase):
    """--running-app-sha is bound to the running build's served health, container, compose tag and INSTALLED renderer."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name) / 'repo'
        git = lambda *args: subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True, text=True).stdout.strip()
        subprocess.run(['git', 'init', '-q', str(self.repo)], check=True)
        git('config', 'user.email', 'synthetic@example.invalid'); git('config', 'user.name', 'synthetic')
        self.renderer = self.repo / RELEASE.RENDERER_SOURCE
        self.renderer.parent.mkdir(parents=True)
        self.renderer.write_text('RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)\nprint("render")\n')
        git('add', '.'); git('commit', '-qm', 'codec renderer')
        self.sha = git('rev-parse', 'HEAD')
        self.renderer.write_text('print("pre-codec render")\n')
        git('commit', '-qam', 'pre-codec renderer')
        self.pre_codec = git('rev-parse', 'HEAD')
        image = 'sha256:' + 'a' * 64
        self.observed = {'gitSha': self.sha, 'servedSha': self.sha, 'killSwitch': '1', 'lockFree': True, 'composeTag': 'stage-app',
                         'imageId': image, 'tagImageId': image, 'composeImageId': image, 'readerCapacity': 52,
                         'rendererSha256': hashlib.sha256(b'RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)\nprint("render")\n').hexdigest()}
        self.probes = []

    def bind(self, observed, sha=None, count=48):
        def run(directory, operation, body, apply, aws, write, fresh=False):
            self.probes.append((operation, fresh, 'stage-app' in body)); return copy.deepcopy(observed)
        with patch.object(RELEASE.rebase_ssm, 'run', run):
            return RELEASE.bind_running_app(sha or self.sha, 'stage-app', self.temp.name, count, self.repo)

    def test_the_exact_running_build_and_installed_renderer_bind(self):
        self.assertEqual(self.bind(self.observed), self.observed)
        self.assertEqual(self.probes, [('registry-encoding-probe-' + self.sha[:12], True, True)])

    def test_any_mismatch_refuses(self):
        cases = {'servedSha': ('servedSha', 'b' * 40), 'container sha': ('gitSha', 'b' * 40), 'compose tag': ('composeTag', 'other'),
                 'image': ('composeImageId', 'sha256:' + 'b' * 64), 'gate open': ('killSwitch', '0'), 'busy host': ('lockFree', False),
                 'renderer bytes': ('rendererSha256', hashlib.sha256(b'print("pre-codec render")\n').hexdigest()),
                 'no renderer': ('rendererSha256', None), 'reader below count': ('readerCapacity', 48)}
        for name, (key, value) in cases.items():
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.bind(dict(self.observed, **{key: value}), count=49)
        # A commit whose renderer cannot expand compact-1 is refused before any probe is sent.
        self.probes.clear()
        with self.assertRaisesRegex(ValueError, 'renderer cannot expand'):
            self.bind(self.observed, sha=self.pre_codec)
        self.assertEqual(self.probes, [])


class CompactReleaseIntegrationTests(unittest.TestCase):
    """apply-app, promote and rollback on a compact secret through the shared stage-2 harness (synthetic AWS)."""
    secret_aws = shared.IntegrationTests.secret_aws
    reader_probe = shared.IntegrationTests.reader_probe
    schema_receipt = shared.IntegrationTests.schema_receipt
    through_ready = shared.IntegrationTests.through_ready
    through_app = shared.IntegrationTests.through_app
    restage = shared.IntegrationTests.restage
    replan = shared.IntegrationTests.replan
    prepare_registry_gc = shared.IntegrationTests.prepare_registry_gc

    def setUp(self):
        shared.IntegrationTests.setUp(self)
        # Representable records: each image reference names its own digest, as live and registry_fixture.
        self.source['lowerImageRef'] = TOOL.REPOSITORY + '@' + self.source['lowerImageDigest']
        self.value.update(previousLowerImageRef=self.source['lowerImageRef'], lowerImageRef=TOOL.REPOSITORY + '@' + self.value['lowerImageDigest'])
        self.store({'keep': 'synthetic', 'EZIL_AWS_KILL_SWITCH': '1',
                    TOOL.KEY: {TOOL.REGION: dict(self.source, releases=CODEC.encode([self.source])), 'other': {'keep': True}}})
        stage1.seed_ledger(self.ledger, self.envelope)
        self.running_deployment = dict(self.source, releases=[self.source])
        self.restage(self.source)
        self.render_codec = True
        self.renderer = []
        self.renderer_refusal = None
        patch.object(RELEASE, 'require_renderer_codec', side_effect=self.require_renderer).start()

    def store(self, outer):
        self.envelope = {'VersionId': version(1), 'SecretString': dumps(outer)}
        self.other_versions, self.previous_id, self.label_holder = {}, None, None

    def secret_aws(self, args, payload=None, lock_fd=None):
        """The shared stage-2 double for plain reads and legacy puts; the documented version/label semantics for the
        compact conditional commit (candidate put under the private label, version reads, the conditional move)."""
        flag = lambda name: args[args.index(name) + 1] if name in args else None
        cas_call = (args[0] in ('describe-secret', 'update-secret-version-stage') or flag('--version-id') or flag('--version-stage')
                    or (args[0] == 'put-secret-value' and 'VersionStages' in json.loads(payload)))
        if not cas_call:
            before = dict(self.envelope)
            result = shared.IntegrationTests.secret_aws(self, args, payload, lock_fd)
            if args[0] == 'put-secret-value':  # a plain legacy put moves AWSCURRENT; keep the old version as AWSPREVIOUS
                self.other_versions[before['VersionId']] = before['SecretString']; self.previous_id = before['VersionId']
            return result
        shared.IntegrationTests.secret_aws(self, ['describe-secret'], None, lock_fd)  # flock assertion
        self.calls[-1] = ('secret', args[0])
        fail = ValueError('Secrets Manager command failed (details suppressed)')
        current = self.envelope['VersionId']
        stages = lambda v: sorted([*(['AWSCURRENT'] if v == current else []), *(['AWSPREVIOUS'] if v == self.previous_id else []),
                                   *([TOOL.secret_cas.LABEL] if v == self.label_holder else [])])
        if args[0] == 'describe-secret':
            return {'VersionIdsToStages': {v: stages(v) for v in (current, *self.other_versions) if stages(v)}}
        if args[0] == 'put-secret-value':
            request = json.loads(payload); token = request['ClientRequestToken']
            self.assertEqual(request['VersionStages'], [TOOL.secret_cas.LABEL])
            if token in self.other_versions and self.other_versions[token] != request['SecretString']: raise fail
            self.other_versions[token] = request['SecretString']; self.label_holder = token
            return {'VersionId': token}
        if args[0] == 'update-secret-version-stage':
            label, move, remove = flag('--version-stage'), flag('--move-to-version-id'), flag('--remove-from-version-id')
            if label == 'AWSCURRENT':
                if remove != current or move not in self.other_versions: raise fail
                self.other_versions[current] = self.envelope['SecretString']; self.previous_id = current
                self.envelope = {'VersionId': move, 'SecretString': self.other_versions.pop(move)}
            elif self.label_holder == remove and move is None:
                self.label_holder = None
            else:
                raise fail
            return {}
        version_id = flag('--version-id') or (self.previous_id if flag('--version-stage') == 'AWSPREVIOUS' else None)
        if version_id is None or (version_id != current and version_id not in self.other_versions): raise fail
        return {'VersionId': version_id, 'SecretString': self.stored_string(version_id), 'VersionStages': stages(version_id)}

    def stored_string(self, version_id):
        return self.envelope['SecretString'] if version_id == self.envelope['VersionId'] else self.other_versions[version_id]

    def require_renderer(self, sha):
        self.renderer.append(sha)
        if self.renderer_refusal: raise ValueError(self.renderer_refusal)
        return 'b' * 40

    def aws(self, *args):
        # install-host.sh renders app.env from the stored secret: a codec renderer expands compact-1 to the legacy
        # list; a pre-codec renderer (render_codec False) hands the envelope to the app unchanged.
        if args[:2] != ('ssm', 'get-command-invocation') or not self.render_codec:
            return shared.IntegrationTests.aws(self, *args)
        stored = self.envelope
        outer = manifest.loads(stored['SecretString']); region = outer[TOOL.KEY][TOOL.REGION]
        if CODEC.is_envelope(region.get('releases')): region['releases'] = CODEC.decode(region['releases'])
        self.envelope = {**stored, 'SecretString': dumps(outer)}
        try:
            return shared.IntegrationTests.aws(self, *args)
        finally:
            self.envelope = stored

    def stored_registry(self):
        return manifest.loads(self.envelope['SecretString'])[TOOL.KEY][TOOL.REGION]['releases']

    def test_apply_app_promote_and_rollback_keep_compact_and_the_app_reads_legacy(self):
        plan_app = RELEASE.load_plan(self.path)['rollout']['app']['gitSha']
        before = pair(self.running_deployment)
        self.through_app()
        self.assertEqual(self.renderer, [plan_app])
        RELEASE.promote(self.manifest, True)
        target = manifest.read(self.manifest)
        self.assertTrue(CODEC.is_envelope(self.stored_registry()))
        self.assertEqual(CODEC.decode(self.stored_registry()), [self.source, target])
        self.assertEqual(self.running_deployment['releases'], [self.source, target])  # rendered legacy view
        _, d = RELEASE.secret_deployment(self.envelope)
        latest = RELEASE.load_ledger(self.ledger)['entries'][-1]
        self.assertEqual((latest['operation'], latest['registrySha256']), ('promote-canary', RELEASE.release_state(d, latest['appGitSha'])['registrySha256']))
        RELEASE.promote(self.manifest, True, rollback=True)
        self.assertTrue(CODEC.is_envelope(self.stored_registry()))
        self.assertEqual(CODEC.decode(self.stored_registry()), [self.source, target])
        self.assertEqual(pair(self.running_deployment), before)
        self.assertEqual(self.renderer, [plan_app] * 3)
        self.assertEqual(self.calls.count(('secret', 'put-secret-value')), 2)

    def test_apply_app_without_the_renderer_codec_refuses_before_install_or_write(self):
        self.through_ready()
        ledger = self.ledger.read_bytes(); self.calls.clear(); original = copy.deepcopy(self.envelope)
        self.renderer_refusal = 'target app renderer cannot expand the compact release registry'
        with self.assertRaisesRegex(ValueError, 'renderer cannot expand'):
            RELEASE.apply_app(self.manifest, True)
        self.assertFalse(any(c[:2] == ('ssm', 'send-command') for c in self.calls))
        self.assertNotIn(('secret', 'put-secret-value'), self.calls)
        self.assertEqual((self.ledger.read_bytes(), self.envelope), (ledger, original))
        self.assertFalse((self.directory / 'apply-app-receipt.json').exists())
        self.assertIn('target app renderer cannot expand the compact release registry', RELEASE.PUBLIC_REASONS)

    def test_promote_and_rollback_without_the_renderer_codec_refuse_before_journal_or_write(self):
        self.through_app()
        journal = self.directory / 'rebase-promotion.json'
        for rollback in (False, True):
            if rollback:  # rollback needs a completed promotion first, made with a codec renderer
                self.renderer_refusal = None; RELEASE.promote(self.manifest, True)
                self.assertEqual(manifest.read(journal)['status'], 'promoted')
            ledger = self.ledger.read_bytes(); self.calls.clear(); original = copy.deepcopy(self.envelope)
            calls = len(self.renderer)
            self.renderer_refusal = 'target app renderer cannot expand the compact release registry'
            with self.subTest(rollback=rollback), self.assertRaisesRegex(ValueError, '^target app renderer cannot expand'):
                RELEASE.promote(self.manifest, True, rollback=rollback)
            self.assertEqual(len(self.renderer), calls + 1)
            self.assertFalse(any(c[:2] == ('ssm', 'send-command') for c in self.calls))
            self.assertNotIn(('secret', 'put-secret-value'), self.calls)
            self.assertEqual((self.ledger.read_bytes(), self.envelope), (ledger, original))
            if rollback: self.assertEqual(manifest.read(journal)['status'], 'promoted')
            else: self.assertFalse(journal.exists())

    def test_a_pre_codec_renderer_is_refused_by_the_app_readback(self):
        # Defence in depth only: the renderer guard above is what prevents this install. Here the app received the
        # envelope, its Node readback hashes that object, and the payload's expected-deployment check fails.
        self.render_codec = False
        self.through_ready()
        with self.assertRaisesRegex(ValueError, '^SSM operation failed'):
            RELEASE.apply_app(self.manifest, True)
        self.assertTrue(CODEC.is_envelope(self.running_deployment['releases']))
        self.assertNotIn(('secret', 'put-secret-value'), self.calls)
        self.assertFalse((self.directory / 'apply-app-receipt.json').exists())

    def test_outside_write_before_the_compact_promotion_commit_is_preserved_and_a_rerun_recovers(self):
        self.through_app()
        target = manifest.read(self.manifest)
        real, raced = RELEASE.json_tool.secret_aws, {}
        def racing(args, payload=None, lock_fd=None):
            # An approved writer (for example the gate helper) lands right after the candidate readback.
            result = real(args, payload, lock_fd)
            if args[0] == 'get-secret-value' and '--version-id' in args and not raced:
                outer = manifest.loads(self.envelope['SecretString']); outer['GATE_NOTE'] = 'later-approved'
                self.other_versions[self.envelope['VersionId']] = self.envelope['SecretString']
                self.previous_id = self.envelope['VersionId']
                raced['id'] = version(99); self.envelope = {'VersionId': raced['id'], 'SecretString': dumps(outer)}
            return result
        with patch.object(RELEASE.json_tool, 'secret_aws', racing), \
                self.assertRaisesRegex(ValueError, 'secret changed before conditional commit; outside write preserved'):
            RELEASE.promote(self.manifest, True)
        journal = manifest.read(self.directory / 'rebase-promotion.json')
        self.assertEqual(journal['status'], 'promotion-pending')
        self.assertEqual(self.envelope['VersionId'], raced['id'])  # the outside write is current and intact
        self.assertEqual(CODEC.decode(self.stored_registry()), [self.source])  # our append never landed
        self.assertFalse(any(c[:2] == ('ssm', 'send-command') and 'promote-app' in ' '.join(map(str, c)) for c in self.calls))
        # Recovery: rerunning the same plan recomputes from the new AWSCURRENT and keeps both changes.
        RELEASE.promote(self.manifest, True)
        outer = manifest.loads(self.envelope['SecretString'])
        self.assertEqual((outer['GATE_NOTE'], CODEC.decode(self.stored_registry())), ('later-approved', [self.source, target]))
        self.assertEqual(manifest.read(self.directory / 'rebase-promotion.json')['status'], 'promoted')
        self.assertEqual(self.previous_id, raced['id'])

    def test_promotion_enforces_the_65504_byte_rendered_value_bound_before_any_write(self):
        self.through_app()
        target = manifest.read(self.manifest)
        outer = manifest.loads(self.envelope['SecretString'])
        after = TOOL.edit_release_secret({'SecretString': dumps(outer)}, pair(self.source), pair(target), [self.source, target])
        grown = lambda o: live.compact_bytes(TOOL.secret_deployments(o)[0])
        pad = 65505 - grown(after) - len(',"pad":""')
        outer[TOOL.KEY]['other']['pad'] = 'x' * (pad - 1)  # the same promotion lands at exactly 65,504: accepted
        self.assertEqual(grown(TOOL.edit_release_secret({'SecretString': dumps(outer)}, pair(self.source), pair(target), [self.source, target])), 65504)
        outer[TOOL.KEY]['other']['pad'] = 'x' * pad  # one byte more: 65,505
        self.store(outer); stage1.seed_ledger(self.ledger, self.envelope)
        ledger = self.ledger.read_bytes(); self.calls.clear(); original = copy.deepcopy(self.envelope)
        with self.assertRaisesRegex(ValueError, re.escape(TOOL.EXPANDED_REGISTRY_FULL)):
            RELEASE.promote(self.manifest, True)
        self.assertNotIn(('secret', 'put-secret-value'), self.calls)
        self.assertEqual((self.ledger.read_bytes(), self.envelope), (ledger, original))

    def test_legacy_secret_never_asks_for_the_renderer(self):
        outer = manifest.loads(self.envelope['SecretString'])
        outer[TOOL.KEY][TOOL.REGION]['releases'] = [self.source]
        self.store(outer); stage1.seed_ledger(self.ledger, self.envelope)
        self.through_app(); RELEASE.promote(self.manifest, True)
        self.assertEqual(self.renderer, [])
        self.assertIsInstance(self.stored_registry(), list)

    def test_full_legacy_encoding_names_the_conversion_and_promotes_after_an_encoding_only_change(self):
        self.through_ready()
        target = manifest.read(self.manifest)
        outer = manifest.loads(self.envelope['SecretString'])
        outer[TOOL.KEY][TOOL.REGION]['releases'] = [self.source]
        # Pad an unrelated secret value so the legacy secret fits now but not after one more record.
        probe = TOOL.edit_release_secret({'SecretString': dumps(outer)}, pair(self.source), pair(target), [self.source, target])
        outer['keep'] += 'x' * (65536 - live.compact_bytes(probe) + 1)
        self.store(outer); stage1.seed_ledger(self.ledger, self.envelope)
        self.assertLessEqual(live.compact_bytes(outer), 65536)
        RELEASE.apply_app(self.manifest, True)
        ledger = self.ledger.read_bytes(); self.calls.clear(); original = copy.deepcopy(self.envelope)
        message = ('app SecretString exceeds Secrets Manager 65536-byte limit; legacy release registry encoding is full: '
                   'run json-tool.py secret-registry-encoding compact first')
        with self.assertRaisesRegex(ValueError, '^' + re.escape(message) + '$'):
            RELEASE.promote(self.manifest, True)
        self.assertIn(message, RELEASE.PUBLIC_REASONS)
        self.assertNotIn(('secret', 'put-secret-value'), self.calls)
        self.assertEqual((self.ledger.read_bytes(), self.envelope), (ledger, original))
        # The operator's encoding-only change (a new secret version): no ledger drift, and promotion proceeds compact.
        converted, before, after = TOOL.convert_registry_encoding(manifest.loads(self.envelope['SecretString']), 'compact', lambda: None)
        self.assertEqual(before, after)
        self.other_versions[self.envelope['VersionId']] = self.envelope['SecretString']
        self.previous_id = self.envelope['VersionId']
        self.envelope = {'VersionId': version(2), 'SecretString': dumps(converted)}
        self.assertEqual(self.renderer, [])
        RELEASE.promote(self.manifest, True)
        self.assertEqual(len(self.renderer), 1)
        self.assertEqual(CODEC.decode(self.stored_registry()), [self.source, target])
        self.assertLessEqual(len(self.envelope['SecretString'].encode()), 65536)
        self.assertEqual(self.running_deployment['releases'], [self.source, target])

    def test_registry_gc_commit_refuses_a_compact_registry_before_any_write(self):
        outer = manifest.loads(self.envelope['SecretString'])
        outer[TOOL.KEY][TOOL.REGION]['releases'] = [self.source]
        self.store(outer); stage1.seed_ledger(self.ledger, self.envelope)
        commit, _ = self.prepare_registry_gc()
        live_outer = manifest.loads(self.envelope['SecretString'])
        region = live_outer[TOOL.KEY][TOOL.REGION]; region['releases'] = CODEC.encode(region['releases'])
        self.envelope = {**self.envelope, 'SecretString': dumps(live_outer)}
        ledger = self.ledger.read_bytes(); self.calls.clear(); original = copy.deepcopy(self.envelope)
        with self.assertRaisesRegex(ValueError, 'GC refuses a release-registry/compact-1 registry'):
            commit()
        self.assertNotIn(('secret', 'put-secret-value'), self.calls)
        self.assertEqual((self.ledger.read_bytes(), self.envelope), (ledger, original))
        directory = next(self.directory.glob('registry-gc-g*'))
        self.assertFalse((directory / 'ledger-pending.json').exists() or (directory / 'secret-write-intent.json').exists())


if __name__ == '__main__':
    unittest.main(verbosity=2)
