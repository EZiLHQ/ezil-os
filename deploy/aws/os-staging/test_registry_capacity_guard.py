#!/usr/bin/env python3
"""install-host.sh's release-registry guard and deploy.sh's capacity label, run from their exact bytes.

Offline: the guard program is executed with subprocess.run replaced, and the real installer runs in the
shared PATH-shim sandbox (fake S3/Docker/AWS). No AWS, no Docker, no secret.
"""
import contextlib
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_deploy_tooling import SandboxTestCase  # noqa: E402

from test_deploy_tooling import JOBS, PROD_BUCKET, RENDER_ENV_STUB, rendered_production  # noqa: E402

INSTALLER = (HERE / 'install-host.sh').read_text()
DEPLOY = (HERE / 'deploy.sh').read_text()
_spec = importlib.util.spec_from_file_location('render_env', HERE / 'render-env.py')
RENDERER = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(RENDERER)
CODEC = 'release-registry/compact-1'
GUARD = re.findall(r"<<'OS_REGISTRY_CAPACITY_PY'\n(.*?)\nOS_REGISTRY_CAPACITY_PY\n", INSTALLER, re.S)
LABEL = re.findall(r"registry_capacity=\$\(python3 - \"\$build_root/app/src/server/lib/compute/aws-rebase-release.ts\" \"\$environment\" <<'PY'\n(.*?)\nPY\n\)",
                   DEPLOY, re.S)


def registry(count):
    record = {'amiId': 'ami-' + '1' * 17}
    return {'ap-south-1': {'amiId': 'ami-' + '2' * 17, 'releases': [dict(record, n=n) for n in range(count)]}}


def envelope(count, **overrides):
    """A synthetic release-registry/compact-1 envelope (deploy/aws/mum/REGISTRY-CODEC.md) holding count records."""
    records = [[format(n + 1, '017x'), f'1.0.{n}', format(n + 1, '064x'), format(n, '064x') if n else None,
                format(n + 1, '040x'), str(n + 10), str(n + 10), None, str(n + 10), '2026-12-01T00:00:00.000Z']
               for n in range(count)]
    return {'codec': CODEC, 'accountId': '452630323510', 'region': 'ap-south-1', 'namespace': 'mum',
            'launchTemplateId': 'lt-' + '0' * 17,
            'repository': '452630323510.dkr.ecr.ap-south-1.amazonaws.com/ezil-mum-synthetic-applicationimages',
            'records': records, **overrides}


def compact_registry(count, **overrides):
    return {'ap-south-1': {'amiId': 'ami-' + '2' * 17, 'releases': envelope(count, **overrides)}}


DECLARATION = 'RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)'
CODEC_RENDERER = (HERE / 'render-env.py').read_text()
assert CODEC_RENDERER.count(DECLARATION + '\n') == 1
PRE_CODEC_RENDERER = CODEC_RENDERER.replace(DECLARATION + '\n', '')


def runtime_bundle(renderer=CODEC_RENDERER, members=None):
    """A deploy.sh-shaped runtime tar.gz; members (name -> file bytes, or ('type', tarfile type) for a link or
    directory) overrides the default three files."""
    if members is None:
        members = {'compose.yaml': b'name: ezil-os-staging\n', 'Caddyfile': b'os-staging.ezil.work {\n}\n',
                   'render-env.py': renderer.encode() if isinstance(renderer, str) else renderer}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
        for name, data in (members.items() if isinstance(members, dict) else members):
            info = tarfile.TarInfo(name)
            if isinstance(data, tuple):
                info.type, info.linkname = data[1], 'compose.yaml'
                archive.addfile(info)
            else:
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def image_archive(labels, entries=1, config_ref=None):
    """A docker-save shaped gzip tar: manifest.json -> Config blob carrying the image labels."""
    config = json.dumps({'architecture': 'amd64', 'os': 'linux', 'config': {'Labels': labels}}).encode()
    name = 'blobs/sha256/' + hashlib.sha256(config).hexdigest()
    members = {'manifest.json': json.dumps([{'Config': config_ref or name, 'RepoTags': ['ezil-os-staging:old'], 'Layers': []}] * entries).encode(),
               name: config, 'blobs/sha256/' + 'f' * 64: b'layer bytes'}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as archive:
        for member, data in members.items():
            info = tarfile.TarInfo(member)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return gzip.compress(buffer.getvalue())


class GuardTests(unittest.TestCase):
    SANITIZED = {'AWS_CONFIG_FILE': '/dev/null', 'AWS_SHARED_CREDENTIALS_FILE': '/dev/null',
                 'EZIL_REGISTRY_SECRET_ID': 'ezil-os/billing-staging/app', 'EZIL_REGISTRY_LEGACY': '32'}
    PRODUCTION = dict(SANITIZED, EZIL_REGISTRY_SECRET_ID='ezil-os/production/app', EZIL_REGISTRY_LEGACY='26')

    def run_guard(self, labels, count, source='secret', secret_ok=True, raw=None, environment=None, archive=None, running=None,
                  runtime=None, secret_string=None):
        deployments = json.dumps(registry(count)) if raw is None else raw
        calls = []

        def run(command, **kwargs):
            calls.append((command, kwargs))
            self.assertEqual(command[:6], ['aws', '--region', 'ap-south-1', '--no-cli-pager', 'secretsmanager', 'get-secret-value'])
            self.assertNotIn('env', kwargs)  # inherits install-host.sh's exported instance-role-only environment
            # The environment's own app secret: billing-staging for staging, production for production.
            self.assertEqual(command[command.index('--secret-id') + 1], os.environ['EZIL_REGISTRY_SECRET_ID'])
            self.assertIs(kwargs['stdin'], subprocess.DEVNULL)
            secret = json.dumps({'CRON_SECRET': 'x' * 40, 'EZIL_AWS_LIFECYCLE_DEPLOYMENTS': deployments}) \
                if secret_string is None else secret_string
            return subprocess.CompletedProcess(command, 0 if secret_ok else 255, stdout=json.dumps({'SecretString': secret}), stderr='')

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'old.tar.gz'
            path.write_bytes(image_archive(labels) if archive is None else archive)
            bundle = Path(directory) / 'old.runtime.tar.gz'
            bundle.write_bytes(runtime_bundle() if runtime is None else runtime)
            if source == 'env':
                env = Path(directory) / 'app.env'
                env.write_text('CRON_SECRET=' + 'x' * 40 + '\nEZIL_AWS_LIFECYCLE_DEPLOYMENTS=' + deployments + '\n')
                source = str(env)
            argv = ['-', str(path), str(bundle), source, *([] if running is None else [running])]
            stderr = io.StringIO()
            with patch.object(sys, 'argv', argv), patch('subprocess.run', side_effect=run), contextlib.redirect_stderr(stderr), \
                    patch.dict('os.environ', self.SANITIZED if environment is None else environment, clear=False):
                try:
                    exec(compile(GUARD[0], 'install-host-registry-guard', 'exec'), {'__name__': '__main__'})
                    outcome = None
                except SystemExit as error:
                    outcome = None if error.code in (None, 0) else str(error.code)
        self.assertNotIn('x' * 40, (outcome or '') + stderr.getvalue())  # never prints a secret value
        return outcome, calls

    def test_exactly_one_guard_program(self):
        self.assertEqual(len(GUARD), 1)
        self.assertEqual(len(LABEL), 1)

    def test_legacy_registry_accepts_any_image_without_reading_it(self):
        for labels in (None, {}, {'work.ezil.registry-capacity': '32'}, {'work.ezil.registry-capacity': 'junk'}):
            for count in (1, 31, 32):
                with self.subTest(labels=labels, count=count):
                    self.assertIsNone(self.run_guard(labels, count)[0])
        self.assertIsNone(self.run_guard({}, 32, archive=b'not an archive')[0])  # nothing is parsed at or below 32

    def test_past_thirty_two_requires_a_reading_image(self):
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '33'}, 33)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '33'}, 33, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '35'}, 35)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '35'}, 35, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '36'}, 36)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '36'}, 36, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '37'}, 37)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '37'}, 37, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '38'}, 38)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '38'}, 38, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '39'}, 39)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '40'}, 40)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '39'}, 39, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '40'}, 40, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '41'}, 41)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '41'}, 41, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '42'}, 42)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '42'}, 42, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '43'}, 43)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '43'}, 43, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '44'}, 44)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '44'}, 44, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '45'}, 45)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '45'}, 45, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '46'}, 46)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '46'}, 46, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '47'}, 47)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '47'}, 47, source='env')[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '48'}, 48)[0])
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '48'}, 48, source='env')[0])
        for labels, count in ((None, 33), ({}, 33), ({'org.opencontainers.image.revision': 'e' * 40}, 33),
                              ({'work.ezil.registry-capacity': '32'}, 33), ({'work.ezil.registry-capacity': '033'}, 33),
                              ({'work.ezil.registry-capacity': '33'}, 34), ({'work.ezil.registry-capacity': ' 33'}, 33),
                              ({'work.ezil.registry-capacity': '34'}, 35), ({'work.ezil.registry-capacity': '35'}, 36),
                              ({'work.ezil.registry-capacity': '36'}, 37), ({'work.ezil.registry-capacity': '37'}, 38),
                              ({'work.ezil.registry-capacity': '38'}, 39), ({'work.ezil.registry-capacity': '39'}, 40),
                              ({'work.ezil.registry-capacity': '40'}, 41), ({'work.ezil.registry-capacity': '41'}, 42),
                              ({'work.ezil.registry-capacity': '42'}, 43), ({'work.ezil.registry-capacity': '43'}, 44),
                              ({'work.ezil.registry-capacity': '44'}, 45), ({'work.ezil.registry-capacity': '45'}, 46),
                              ({'work.ezil.registry-capacity': '46'}, 47), ({'work.ezil.registry-capacity': '47'}, 48),
                              ({'work.ezil.registry-capacity': '48'}, 49)):
            for source in ('secret', 'env'):
                with self.subTest(labels=labels, count=count, source=source):
                    outcome, _ = self.run_guard(labels, count, source=source)
                    self.assertEqual(outcome, 'Image cannot read the live release registry; refused before install')

    def test_production_keeps_its_legacy_twenty_six(self):
        production = self.PRODUCTION
        for labels in (None, {}, {'work.ezil.registry-capacity': 'junk'}):
            for count in (1, 25, 26):
                with self.subTest(labels=labels, count=count):
                    self.assertIsNone(self.run_guard(labels, count, environment=production)[0])
        self.assertIsNone(self.run_guard({}, 26, environment=production, archive=b'not an archive')[0])
        for labels, count in ((None, 27), ({}, 27), ({'work.ezil.registry-capacity': '26'}, 27),
                              ({'work.ezil.registry-capacity': '32'}, 33), ({'work.ezil.registry-capacity': '35'}, 36),
                              ({'work.ezil.registry-capacity': '36'}, 37), ({'work.ezil.registry-capacity': '37'}, 38),
                              ({'work.ezil.registry-capacity': '38'}, 39), ({'work.ezil.registry-capacity': '39'}, 40),
                              ({'work.ezil.registry-capacity': '40'}, 41), ({'work.ezil.registry-capacity': '41'}, 42),
                              ({'work.ezil.registry-capacity': '42'}, 43), ({'work.ezil.registry-capacity': '43'}, 44),
                              ({'work.ezil.registry-capacity': '44'}, 45), ({'work.ezil.registry-capacity': '45'}, 46),
                              ({'work.ezil.registry-capacity': '46'}, 47), ({'work.ezil.registry-capacity': '47'}, 48),
                              ({'work.ezil.registry-capacity': '48'}, 49)):
            for source in ('secret', 'env'):
                with self.subTest(labels=labels, count=count, source=source):
                    outcome, _ = self.run_guard(labels, count, source=source, environment=production)
                    self.assertEqual(outcome, 'Image cannot read the live release registry; refused before install')
        for label, count in (('27', 27), ('36', 36), ('37', 37), ('38', 38), ('39', 39), ('40', 40), ('41', 41), ('42', 42), ('43', 43), ('44', 44), ('45', 45), ('46', 46), ('47', 47), ('48', 48)):
            self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': label}, count, environment=production)[0])
        # After the recreate a production app must itself prove a reader past twenty-six.
        self.assertIsNone(self.run_guard({}, 26, source='env', running='unavailable', environment=production)[0])
        outcome, _ = self.run_guard({}, 27, source='env', running='26', environment=production)
        self.assertTrue(outcome.startswith('Running app cannot read the live release registry.'), outcome)

    def test_native_registry_enforces_capacity_before_install_in_both_environments(self):
        deployments = registry(45)
        for environment in (self.SANITIZED, self.PRODUCTION):
            for raw in (deployments, json.dumps(deployments)):
                with self.subTest(environment=environment, shape=type(raw)):
                    self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '45'}, 45,
                                                     raw=raw, environment=environment)[0])
                    self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '44'}, 45,
                                                    raw=raw, environment=environment)[0],
                                     'Image cannot read the live release registry; refused before install')

    def test_invalid_native_registry_does_not_bypass_capacity_check(self):
        for raw in ([], True, 7, {'ap-south-1': []}, {'ap-south-1': {'releases': {}}}):
            with self.subTest(raw=raw):
                self.assertEqual(self.run_guard({}, 1, raw=raw)[0], 'Invalid release registry')

    def test_compact_secret_counts_its_records_against_the_image_label(self):
        refused = 'Image cannot read the live release registry; refused before install'
        for raw in (compact_registry(49), json.dumps(compact_registry(49))):  # native object and legacy JSON-string map
            with self.subTest(shape=type(raw).__name__):
                self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '48'}, 1, raw=raw)[0], refused)
                self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '52'}, 1, raw=raw)[0])
                self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '49'}, 1, raw=raw)[0])
                for labels in (None, {}, {'work.ezil.registry-capacity': 'junk'}, {'org.opencontainers.image.revision': 'e' * 40}):
                    self.assertEqual(self.run_guard(labels, 1, raw=raw)[0], refused)  # unlabelled: a legacy-limit reader
        # At or below the legacy limit a compact registry, like a legacy one, needs no reading image.
        for count in (1, 32):
            self.assertIsNone(self.run_guard({}, 1, raw=compact_registry(count), archive=b'not an archive')[0])
        self.assertEqual(self.run_guard({}, 1, raw=compact_registry(33))[0], refused)
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '33'}, 1, raw=compact_registry(33))[0])

    def test_production_refuses_a_compact_secret_whatever_the_label_or_renderer(self):
        refused = 'Compact release registry is staging-only; refused before install'
        reading = {'work.ezil.registry-capacity': '52'}
        for count in (1, 26, 27, 49, 52):
            for raw in (compact_registry(count), json.dumps(compact_registry(count))):
                for labels, runtime in ((reading, runtime_bundle()), ({}, runtime_bundle()), (reading, runtime_bundle(PRE_CODEC_RENDERER)),
                                        (reading, b'not an archive')):
                    with self.subTest(count=count, shape=type(raw).__name__, labels=labels, runtime=runtime[:4]):
                        outcome, calls = self.run_guard(labels, 1, raw=raw, environment=self.PRODUCTION, runtime=runtime,
                                                        archive=image_archive(labels))
                        self.assertEqual(outcome, refused)
                        self.assertEqual(len(calls), 1)  # only the secret read; nothing else is consulted
        # A malformed envelope keeps its earlier refusal; staging with the same compact secret is accepted.
        self.assertEqual(self.run_guard(reading, 1, raw=compact_registry(49, extra=1), environment=self.PRODUCTION)[0],
                         'Invalid release registry')
        self.assertIsNone(self.run_guard(reading, 1, raw=compact_registry(49))[0])
        # The rendered path stays legacy-only in production too.
        self.assertEqual(self.run_guard(reading, 1, source='env', raw=json.dumps(compact_registry(49)),
                                        environment=self.PRODUCTION)[0], 'Invalid release registry')

    def test_production_legacy_secrets_are_unaffected(self):
        for runtime in (runtime_bundle(), runtime_bundle(PRE_CODEC_RENDERER), b'not an archive'):
            with self.subTest(runtime=runtime[:4]):
                for count in (1, 26):
                    self.assertIsNone(self.run_guard({}, count, environment=self.PRODUCTION, runtime=runtime)[0])
                self.assertEqual(self.run_guard({}, 27, environment=self.PRODUCTION, runtime=runtime)[0],
                                 'Image cannot read the live release registry; refused before install')
                for label, count in (('27', 27), ('48', 48), ('52', 49), ('52', 52)):
                    self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': label}, count,
                                                     environment=self.PRODUCTION, runtime=runtime)[0])
                    self.assertIsNone(self.run_guard({}, count, source='env', running=label,
                                                     environment=self.PRODUCTION, runtime=runtime)[0])

    def test_rendered_envelope_is_refused_before_and_after_recreate(self):
        # A pre-codec render-env.py forwards the envelope as-is; the rendered-env checks never decode it.
        for count in (1, 32, 49):
            for running in (None, '52'):
                with self.subTest(count=count, running=running):
                    outcome, calls = self.run_guard({'work.ezil.registry-capacity': '52'}, 1, source='env',
                                                    raw=json.dumps(compact_registry(count)), running=running)
                    self.assertEqual(outcome, 'Invalid release registry')
                    self.assertEqual(calls, [])  # the rendered file alone decides; the secret is not read

    def test_malformed_envelope_is_refused_on_the_secret_path(self):
        good = envelope(49)
        cases = {
            'unknown codec': envelope(49, codec='release-registry/compact-2'),
            'codec prefix': envelope(49, codec='release-registry/compact-1 '),
            'empty records': envelope(49, records=[]),
            'records object': envelope(49, records={'0': good['records'][0]}),
            'short record': envelope(49, records=good['records'][:-1] + [good['records'][-1][:9]]),
            'long record': envelope(49, records=good['records'][:-1] + [good['records'][-1] + ['x']]),
            'record object': envelope(49, records=good['records'][:-1] + [dict(enumerate(good['records'][-1]))]),
            'extra key': envelope(49, extra=1),
            'missing key': {k: v for k, v in good.items() if k != 'repository'},
            'reordered keys': dict(reversed(list(good.items()))),
            'no codec': {k: v for k, v in good.items() if k != 'codec'},
        }
        for name, value in cases.items():
            for raw in ({'ap-south-1': {'releases': value}}, json.dumps({'ap-south-1': {'releases': value}})):
                with self.subTest(name=name, shape=type(raw).__name__):
                    self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '52'}, 1, raw=raw)[0],
                                     'Invalid release registry')

    def test_compact_counting_does_not_change_legacy_rules(self):
        # Legacy lists keep every existing outcome on both paths, at and past the old 48-record image.
        for source in ('secret', 'env'):
            with self.subTest(source=source):
                self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '52'}, 49, source=source)[0])
                self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '52'}, 52, source=source)[0])
                self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '52'}, 53, source=source)[0],
                                 'Image cannot read the live release registry; refused before install')
                self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '48'}, 49, source=source)[0],
                                 'Image cannot read the live release registry; refused before install')
        for raw in ({'ap-south-1': {'releases': {}}}, {'ap-south-1': {'releases': {'codec': CODEC}}},
                    {'ap-south-1': {'releases': {'codec': CODEC, 'records': []}}}):
            with self.subTest(raw=raw):
                self.assertEqual(self.run_guard({}, 1, raw=raw)[0], 'Invalid release registry')
        # The guard's envelope keys are the spec's (and the renderer's) exact keys, in order.
        self.assertEqual(list(envelope(1)), list(RENDERER.COMPACT_ENVELOPE_KEYS))
        self.assertIn('ENVELOPE = ' + repr(RENDERER.COMPACT_ENVELOPE_KEYS).replace("'", '"'), GUARD[0])
        self.assertIn(f'releases["codec"] == "{RENDERER.RELEASE_REGISTRY_CODECS[0]}"', GUARD[0])

    def test_compact_secret_requires_the_runtime_renderer_to_declare_the_codec(self):
        refused = 'Runtime renderer cannot expand the compact release registry; refused before install'
        reading = {'work.ezil.registry-capacity': '52'}
        self.assertIsNone(self.run_guard(reading, 1, raw=compact_registry(49), runtime=runtime_bundle())[0])
        # Whatever the count or label: a pre-codec renderer would write the raw envelope into app.env.
        for renderer in (PRE_CODEC_RENDERER, RENDER_ENV_STUB):
            for count, labels in ((49, reading), (1, None), (32, {}), (49, None)):
                for raw in (compact_registry(count), json.dumps(compact_registry(count))):
                    with self.subTest(renderer=len(renderer), count=count, labels=labels, shape=type(raw).__name__):
                        self.assertEqual(self.run_guard(labels, 1, raw=raw, runtime=runtime_bundle(renderer))[0], refused)
        declarations = {
            'duplicated': CODEC_RENDERER.replace(DECLARATION + '\n', DECLARATION + '\n' + DECLARATION + '\n'),
            'reassigned': CODEC_RENDERER + 'RELEASE_REGISTRY_CODECS = ()\n',
            'other codec': CODEC_RENDERER.replace(DECLARATION, DECLARATION.replace('compact-1', 'compact-2')),
            'trailing space': CODEC_RENDERER.replace(DECLARATION + '\n', DECLARATION + ' \n'),
            'carriage return': CODEC_RENDERER.replace(DECLARATION + '\n', DECLARATION + '\r\n'),
            'indented only': CODEC_RENDERER.replace(DECLARATION + '\n', '    ' + DECLARATION + '\n'),
            'commented': CODEC_RENDERER.replace(DECLARATION + '\n', '# ' + DECLARATION + '\n'),
        }
        for name, renderer in declarations.items():
            with self.subTest(declaration=name):
                self.assertNotEqual(renderer, CODEC_RENDERER)
                self.assertEqual(self.run_guard(reading, 1, raw=compact_registry(49), runtime=runtime_bundle(renderer))[0], refused)
        unreadable = 'Registry capacity guard could not read the runtime renderer'
        bundles = {
            'no renderer': runtime_bundle(members={'compose.yaml': b'x', 'Caddyfile': b'x'}),
            'two renderers': runtime_bundle(members=[('render-env.py', CODEC_RENDERER.encode())] * 2),
            'renderer symlink': runtime_bundle(members={'compose.yaml': b'x', 'render-env.py': ('type', tarfile.SYMTYPE)}),
            'renderer hard link': runtime_bundle(members={'compose.yaml': b'x', 'render-env.py': ('type', tarfile.LNKTYPE)}),
            'renderer directory': runtime_bundle(members={'render-env.py': ('type', tarfile.DIRTYPE)}),
            'nested renderer': runtime_bundle(members={'cron/render-env.py': CODEC_RENDERER.encode()}),
            'not utf-8': runtime_bundle(b'\xff' + CODEC_RENDERER.encode()),
            'not an archive': b'not an archive',
            'truncated': runtime_bundle()[:60],
        }
        for name, bundle in bundles.items():
            with self.subTest(bundle=name):
                self.assertEqual(self.run_guard(reading, 1, raw=compact_registry(49), runtime=bundle)[0], unreadable)
        # A malformed envelope keeps its earlier refusal; the runtime is not consulted for it.
        self.assertEqual(self.run_guard(reading, 1, raw=compact_registry(49, extra=1), runtime=b'not an archive')[0],
                         'Invalid release registry')

    def test_legacy_secret_and_rendered_checks_never_read_the_runtime(self):
        reading = {'work.ezil.registry-capacity': '52'}
        for runtime in (runtime_bundle(PRE_CODEC_RENDERER), runtime_bundle(RENDER_ENV_STUB), b'not an archive'):
            with self.subTest(runtime=runtime[:8]):
                for count in (1, 32, 49):
                    self.assertIsNone(self.run_guard(reading, count, runtime=runtime)[0])
                    self.assertIsNone(self.run_guard(reading, count, source='env', runtime=runtime)[0])
                self.assertIsNone(self.run_guard({}, 33, source='env', running='33', runtime=runtime)[0])
                self.assertEqual(self.run_guard({}, 33, runtime=runtime)[0],
                                 'Image cannot read the live release registry; refused before install')
                # The rendered file stays legacy-only even beside a codec-declaring runtime.
                self.assertEqual(self.run_guard(reading, 1, source='env', raw=json.dumps(compact_registry(49)),
                                                runtime=runtime_bundle())[0], 'Invalid release registry')

    def test_secret_path_refuses_duplicate_keys_and_non_finite_numbers(self):
        refused = 'App secret JSON has a duplicate key or non-finite number; refused before install'
        native = json.dumps({'CRON_SECRET': 'x' * 40, 'EZIL_AWS_LIFECYCLE_DEPLOYMENTS': compact_registry(49)})
        cases = {
            'top level': native.replace('{', '{"CRON_SECRET": "' + 'x' * 40 + '", ', 1),
            'duplicate records': native.replace('"records": [', '"records": [], "records": [', 1),
            'duplicate region': native.replace('{"ap-south-1": {', '{"ap-south-1": {}, "ap-south-1": {', 1),
            'NaN': native.replace('{', '{"N": NaN, ', 1),
            'Infinity': native.replace('{', '{"N": -Infinity, ', 1),
            'overflowing float': native.replace('{', '{"N": 1e400, ', 1),
        }
        for name, secret in cases.items():
            for environment in (self.SANITIZED, self.PRODUCTION):
                with self.subTest(case=name, environment=environment['EZIL_REGISTRY_LEGACY']):
                    self.assertNotEqual(secret, native)
                    self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '52'}, 1, secret_string=secret,
                                                    environment=environment)[0], refused)
        # A JSON-string map on the secret path is read as strictly; legacy duplicates are refused too (the app's
        # parser refuses them as well).
        for inner in (json.dumps(compact_registry(49)).replace('"records": [', '"records": [], "records": [', 1),
                      '{"ap-south-1": {"releases": []}, "ap-south-1": {"releases": []}}'):
            with self.subTest(inner=inner[:30]):
                self.assertEqual(self.run_guard({'work.ezil.registry-capacity': '52'}, 1, raw=inner)[0], refused)
        self.assertIsNone(self.run_guard({'work.ezil.registry-capacity': '52'}, 1, secret_string=native)[0])
        self.assertIsNone(self.run_guard({}, 1, secret_string=json.dumps({'N': 1.5, 'EZIL_AWS_LIFECYCLE_DEPLOYMENTS': registry(1)}))[0])
        # The rendered path is unchanged: it reads app.env as before.
        self.assertIsNone(self.run_guard({}, 1, source='env', raw='{"ap-south-1": {"releases": []}, "ap-south-1": {"releases": []}}')[0])

    def test_unreviewed_environment_pair_refuses_before_reading(self):
        for pair in ({'EZIL_REGISTRY_SECRET_ID': 'ezil-os/production/app', 'EZIL_REGISTRY_LEGACY': '32'},
                     {'EZIL_REGISTRY_SECRET_ID': 'ezil-os/billing-staging/app', 'EZIL_REGISTRY_LEGACY': '26'},
                     {'EZIL_REGISTRY_SECRET_ID': '', 'EZIL_REGISTRY_LEGACY': ''}):
            with self.subTest(pair=pair):
                outcome, calls = self.run_guard({}, 1, environment=dict(self.SANITIZED, **pair))
                self.assertEqual(outcome, 'Registry capacity guard environment is not a reviewed pair')
                self.assertEqual(calls, [])

    def test_unreadable_archive_refuses_past_thirty_two(self):
        reading = {'work.ezil.registry-capacity': '33'}
        for archive in (b'not an archive', gzip.compress(b'not a tar'), image_archive(reading, entries=2),
                        image_archive(reading, config_ref='blobs/sha256/' + '0' * 64), image_archive(reading)[:60]):
            with self.subTest(archive=archive[:12]):
                self.assertEqual(self.run_guard(reading, 33, archive=archive)[0], 'Registry capacity guard could not read the image labels')

    def test_running_capacity_after_recreate(self):
        for running in ('33', '34'):
            self.assertIsNone(self.run_guard({}, 33, source='env', running=running)[0])
        for running in ('32', 'unavailable', '', '033'):
            with self.subTest(running=running):
                outcome, _ = self.run_guard({'work.ezil.registry-capacity': '33'}, 33, source='env', running=running)
                self.assertTrue(outcome.startswith('Running app cannot read the live release registry. App replacement already ran; '
                                                   'stopped timers remain stopped.'), outcome)
        self.assertIsNone(self.run_guard({}, 32, source='env', running='unavailable')[0])

    def test_unreadable_inputs_refuse(self):
        self.assertEqual(self.run_guard({}, 33, secret_ok=False)[0], 'Registry capacity guard could not read the app secret')
        self.assertEqual(self.run_guard({}, 1, raw='{not json')[0], 'Invalid release registry')
        self.assertEqual(self.run_guard({}, 1, raw=json.dumps({'ap-south-1': {'releases': {}}}))[0], 'Invalid release registry')
        self.assertIsNone(self.run_guard({}, 1, raw=json.dumps({'ap-south-1': {}}))[0])  # no registry yet: nothing to read
        self.assertEqual(self.run_guard({}, 1, source='/nonexistent/app.env')[0], 'Invalid rendered environment')
        outcome, calls = self.run_guard({}, 1, environment=dict(self.SANITIZED, AWS_SHARED_CREDENTIALS_FILE='/root/.aws/credentials'))
        self.assertEqual(outcome, 'Registry capacity guard requires the instance-role-only AWS environment')
        self.assertEqual(calls, [])

    def test_guard_order_in_the_installer(self):
        exported = INSTALLER.index('export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null')
        checksum = INSTALLER.index('raise SystemExit("Checksum mismatch")')
        first = INSTALLER.index('registry_guard secret\n')
        load = INSTALLER.index('gzip -dc "$temporary/$tag.tar.gz" | docker load')
        self.assertLess(exported, first)
        self.assertLess(checksum, first)
        self.assertLess(first, load)  # before load, retag, runtime extraction or timers
        self.assertLess(load, INSTALLER.index('systemctl stop'))
        # The runtime bundle it reads is the checksum-verified one, read before its members are extracted.
        self.assertIn('python3 - "$temporary/$tag.tar.gz" "$temporary/$tag.runtime.tar.gz" "$@" <<\'OS_REGISTRY_CAPACITY_PY\'',
                      INSTALLER)
        self.assertLess(first, INSTALLER.index('raise SystemExit("Invalid runtime bundle")'))
        # One render, from the tarball's own renderer into a private directory, checked before load or any timer stop.
        extract = INSTALLER.index('raise SystemExit("Invalid runtime renderer")')
        render = INSTALLER.index('keys=$(python3 -I "$temporary/render-env.py" "$environment" --output-dir "$prerender" </dev/null)\n')
        rendered = INSTALLER.index('registry_guard "$prerender/app.env"\n')
        self.assertLess(first, extract)
        self.assertLess(INSTALLER.index('prerender=$(mktemp -d "$temporary/render.XXXXXX")\n'), render)
        self.assertLess(extract, render)
        self.assertLess(render, rendered)
        self.assertLess(rendered, load)
        self.assertEqual(INSTALLER.count('render-env.py" "$environment"'), 1)  # one render, from the tarball's copy
        self.assertNotIn('python3 render-env.py', INSTALLER)  # never again from the extracted host copy
        # After the timers stop: the verified files are installed, then rechecked before the recreate.
        install = INSTALLER.index('raise SystemExit("Installed environment differs from the verified render")')
        self.assertLess(INSTALLER.index('systemctl stop'), install)
        second = INSTALLER.index('registry_guard "/etc/$slug/app.env"\n')
        self.assertLess(install, second)
        self.assertLess(second, INSTALLER.index("printf '%s\\n' \"$keys\""))
        up = INSTALLER.index('docker compose --env-file compose.env up -d --force-recreate')
        self.assertLess(second, up)
        third = INSTALLER.index('registry_guard "/etc/$slug/app.env" "$running_capacity"\n')
        self.assertLess(up, third)
        self.assertLess(third, INSTALLER.index('systemctl enable --now'))
        self.assertEqual(INSTALLER.count('registry_guard '), 4)
        # Exactly the two reviewed environment pairs (json-tool.py legacy_registry_capacity()).
        self.assertIn('staging) registry_secret=ezil-os/billing-staging/app registry_legacy=32;;', INSTALLER)
        self.assertIn('production) registry_secret=ezil-os/production/app registry_legacy=26;;', INSTALLER)


KEY = 'EZIL_AWS_LIFECYCLE_DEPLOYMENTS'
SYNTHETIC = {key: 'synthetic-value-never-log-1234567890' for key in RENDERER.REQUIRED}
PRODUCTION_SYNTHETIC = {**SYNTHETIC, 'NEXT_PUBLIC_SUPABASE_URL': 'https://db.ezil.work',
                        'SUPABASE_DATABASE_URL': 'postgres://ezil_os_app:synthetic-password-1234@10.63.20.252:5432/postgres?sslmode=require',
                        'STRIPE_PUBLISHABLE_KEY': 'pk_live_synthetic', 'STRIPE_SECRET': 'sk_live_synthetic'}
PREVIOUS_APP_ENV, PREVIOUS_CRON_ENV = b'PREVIOUS=app.env\n', b'CRON_SECRET="previous-release"\n'
# This file's own sandbox AWS CLI: it needs no environment (the real fetch_secret passes almost none), serves
# state/secret.json, and serves state/secret-after.json (a secret written mid-install) once `systemctl stop` has run,
# or from read number state/switch-after-reads + 1 onward.
AWS_SHIM = r'''#!/usr/bin/env python3
import json, pathlib, shutil, sys
STATE, S3 = pathlib.Path(@STATE@), pathlib.Path(@S3@)
args = sys.argv[1:]
with open(STATE / "log", "a") as log:
    log.write(json.dumps(["aws"] + args) + "\n")
if "get-secret-value" in args:
    reads = STATE / "secret-reads"
    count = (int(reads.read_text()) if reads.exists() else 0) + 1
    reads.write_text(str(count))
    limit, after = STATE / "switch-after-reads", STATE / "secret-after.json"
    switched = (STATE / "secret-switched").exists() or (limit.exists() and count > int(limit.read_text()))
    source = after if switched and after.exists() else STATE / "secret.json"
    print(json.dumps({"SecretString": source.read_text()}))
elif args[3:5] == ["s3", "cp"]:
    bucket, key = args[5][len("s3://"):].split("/", 1)
    if not (S3 / bucket / key).is_file():
        sys.exit(1)
    shutil.copyfile(S3 / bucket / key, args[6])
else:
    sys.exit(2)
'''
SYSTEMCTL_SHIM = r'''#!/usr/bin/env python3
import json, pathlib, sys
STATE = pathlib.Path(@STATE@)
args = sys.argv[1:]
with open(STATE / "log", "a") as log:
    log.write(json.dumps(["systemctl"] + args) + "\n")
if args[:1] == ["stop"]:
    (STATE / "secret-switched").touch()
'''
# The runtime bundle's render-env.py in the sandbox: the real render-env.py main() (arguments, strict secret parse,
# validation, expansion, byte limits, --output-dir), with only its AWS CLI resolved to the sandbox shim. It keeps a copy
# of the app.env it pre-rendered. PRE_CODEC forwards a releases object as it is, as a renderer from before the codec.
REAL_RENDERER_STUB = r'''PRE_CODEC = @PRE_CODEC@
import importlib.util, json, os, pathlib, shutil, sys
state = pathlib.Path(os.environ["SHIM_STATE"])
with open(state / "log", "a") as log:
    log.write(json.dumps(["render-env.py"] + sys.argv[1:]) + "\n")
spec = importlib.util.spec_from_file_location("render_env_real", os.environ["FAKE_REAL_RENDERER"])
real = importlib.util.module_from_spec(spec)
spec.loader.exec_module(real)
os.defpath = os.environ["PATH"]  # the real fetch_secret runs aws with only this PATH: here, the sandbox shim
if os.geteuid() != 0:  # an unprivileged sandbox; the host runs this as root
    os.geteuid = lambda: 0
    os.chown = os.fchown = lambda *args: None
if PRE_CODEC:
    real.expand_lifecycle_deployments = real.holds_release_registry_envelope = lambda deployments: None
code = real.main(sys.argv[1:])
if code == 0 and len(sys.argv) == 4:
    shutil.copyfile(pathlib.Path(sys.argv[3]) / "app.env", state / "prerendered-app.env")
sys.exit(code)
'''


def renderer_stub(declarations=1, pre_codec=False):
    """The sandbox runtime renderer with the codec declaration line `declarations` times."""
    return (DECLARATION + '\n') * declarations + REAL_RENDERER_STUB.replace('@PRE_CODEC@', repr(pre_codec))


class InstallerSandboxTests(SandboxTestCase):
    """The real install-host.sh in the shared PATH-shim sandbox (fake S3/Docker/AWS; nothing leaves the box). Its
    runtime renderer runs the real render-env.py; the host starts with a previous release's env files and timers."""

    def install(self, count, labels=None, running=None, deployments=None, renderer=None, environment='staging',
                secret=None, secret_after=None, switch_after_reads=None, renderer_shape='file'):
        """deployments: the secret's lifecycle map, object or JSON string (default: count legacy records as a string);
        secret: the whole SecretString instead; secret_after: what the secret becomes once a timer stops, or after
        `switch_after_reads` secret reads. renderer: the runtime bundle's render-env.py (default: the codec-aware
        sandbox renderer); renderer_shape: 'file', 'duplicate' (two members) or 'symlink'. environment: staging, or
        production (its bucket, prefix, production-named runtime and bootstrapped host, as InstallHostTests does)."""
        slug = 'ezil-os-production' if environment == 'production' else 'ezil-os-staging'
        if environment == 'production':
            bucket, prefix, args = PROD_BUCKET, 'os/images', ['old', PROD_BUCKET, 'production']
            self.box.publish(bucket, prefix, 'old', slug, rendered_production(self.box))
            (self.box.root / 'host/var/lib/ezil-os-production').mkdir(parents=True, exist_ok=True)
            (self.box.root / 'host/var/lib/ezil-os-production/bootstrap.done').touch()
        else:
            bucket, prefix, args = 'fixture-staging', 'os-staging/images', ['old', 'fixture-staging']
            self.box.publish(bucket, prefix, 'old', slug, self.box.deploy)
        images = self.box.s3 / bucket / prefix
        (images / 'old.tar.gz').write_bytes(image_archive(labels or {}))
        stub = (renderer_stub() if renderer is None else renderer).encode()
        bundle = io.BytesIO()
        with tarfile.open(images / 'old.runtime.tar.gz') as source, tarfile.open(fileobj=bundle, mode='w:gz') as target:
            for member in source.getmembers():
                if member.name == 'render-env.py' and renderer_shape == 'symlink':
                    member.type, member.linkname, member.size = tarfile.SYMTYPE, 'compose.yaml', 0
                    target.addfile(member)
                    continue
                data = stub if member.name == 'render-env.py' else source.extractfile(member).read()
                member.size = len(data)
                for _ in range(2 if member.name == 'render-env.py' and renderer_shape == 'duplicate' else 1):
                    target.addfile(member, io.BytesIO(data))
        (images / 'old.runtime.tar.gz').write_bytes(bundle.getvalue())
        (images / 'old.sha256').write_text(''.join(f"{hashlib.sha256((images / f'old.{s}').read_bytes()).hexdigest()}  old.{s}\n"
                                                  for s in ('tar.gz', 'runtime.tar.gz')))
        if switch_after_reads is not None:
            (self.box.state / 'switch-after-reads').write_text(str(switch_after_reads))
        host = self.box.root / 'host'
        (host / f'etc/{slug}').mkdir(parents=True, exist_ok=True)
        (host / f'etc/{slug}/app.env').write_bytes(PREVIOUS_APP_ENV)
        (host / f'etc/{slug}/cron.env').write_bytes(PREVIOUS_CRON_ENV)
        (host / 'etc/systemd/system').mkdir(parents=True, exist_ok=True)
        for job in JOBS:  # the previous release's timers, so the installer stops them
            (host / f'etc/systemd/system/{slug}-{job}.timer').write_text('[Timer]\n')
        values = PRODUCTION_SYNTHETIC if environment == 'production' else SYNTHETIC
        lifecycle = json.dumps(registry(count)) if deployments is None else deployments
        (self.box.state / 'secret.json').write_text(json.dumps({**values, KEY: lifecycle}) if secret is None else secret)
        if secret_after is not None:
            (self.box.state / 'secret-after.json').write_text(secret_after)
        for name, text in (('aws', AWS_SHIM), ('systemctl', SYSTEMCTL_SHIM)):
            (self.box.bin / name).write_text(text.replace('@STATE@', repr(str(self.box.state))).replace('@S3@', repr(str(self.box.s3))))
        extra = {'FAKE_INSPECT_JSON': json.dumps({'Id': 'sha256:' + 'a' * 64, 'Architecture': 'amd64'}),
                 'FAKE_REAL_RENDERER': str(self.box.deploy / 'render-env.py')}
        if running is not None:
            extra['FAKE_RUNNING_CAPACITY'] = running
        return self.box.install(args, FAKE_SHA='e' * 40, **extra)

    def enabled(self):
        return [c for c in self.box.calls() if c[:3] == ['systemctl', 'enable', '--now']]

    def assertInstalledFromThePreRender(self, environment='staging'):
        """The installed env files are the pre-rendered bytes; nothing reads the secret or renders after a timer stops."""
        slug = 'ezil-os-production' if environment == 'production' else 'ezil-os-staging'
        host, calls = self.box.root / 'host', self.box.calls()
        installed = (host / f'etc/{slug}/app.env').read_bytes()
        self.assertEqual(installed, (self.box.state / 'prerendered-app.env').read_bytes())
        self.assertNotEqual(installed, PREVIOUS_APP_ENV)
        self.assertNotEqual((host / f'etc/{slug}/cron.env').read_bytes(), PREVIOUS_CRON_ENV)
        for name in ('app.env', 'cron.env'):
            self.assertEqual(stat.S_IMODE((host / f'etc/{slug}/{name}').stat().st_mode), 0o600)
        renders = [c for c in calls if c[0] == 'render-env.py']
        self.assertEqual(len(renders), 1)
        self.assertEqual(renders[0][1:3], [environment, '--output-dir'])
        self.assertTrue(Path(renders[0][3]).is_relative_to(self.box.root / 'tmp'))  # under the installer's $temporary
        self.assertFalse(Path(renders[0][3]).exists())  # removed with it
        stop = next(index for index, call in enumerate(calls) if call[:2] == ['systemctl', 'stop'])
        self.assertLess(calls.index(renders[0]), next(index for index, call in enumerate(calls) if call[:2] == ['docker', 'load']))
        self.assertFalse(any(c[0] == 'render-env.py' or 'get-secret-value' in c for c in calls[stop:]))
        return installed

    def test_thirty_three_records_refuse_an_unlabelled_image_before_load(self):
        _, result = self.install(33)
        self.assertRefusedBeforeLoad(result, 'Image cannot read the live release registry; refused before install')

    def test_thirty_three_records_install_with_a_reading_image_and_running_proof(self):
        _, result = self.install(33, {'work.ezil.registry-capacity': '33'}, running='33')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(c[:2] == ['docker', 'load'] for c in self.box.calls()))
        self.assertEqual(len(self.enabled()), 6)
        installed = self.assertInstalledFromThePreRender()
        self.assertIn(f'{KEY}={json.dumps(registry(33))}\n'.encode(), installed)  # a legacy string map, as it was

    def test_running_app_without_capacity_proof_keeps_timers_stopped(self):
        for running in (None, '32', 'unavailable'):
            with self.subTest(running=running):
                self.setUp()
                _, result = self.install(33, {'work.ezil.registry-capacity': '33'}, running=running)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Running app cannot read the live release registry. App replacement already ran; '
                              'stopped timers remain stopped.', result.stderr)
                self.assertTrue(any('up' in c for c in self.box.calls()))
                self.assertEqual(self.enabled(), [])

    def test_legacy_registry_needs_no_label_or_running_capacity(self):
        _, result = self.install(32, running='unavailable')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.enabled()), 6)
        self.assertInstalledFromThePreRender()

    def assertRefusedBeforeLoad(self, result, message, slug='ezil-os-staging', rendered=False):
        """Refused before load, extraction, any timer stop or recreate; the previous env files are byte-unchanged.
        rendered: whether the refusal came at or after the pre-render (render-env.py ran into its private directory)."""
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        calls, host = self.box.calls(), self.box.root / 'host'
        self.assertFalse(any(c[:2] == ['docker', 'load'] for c in calls))
        self.assertFalse(any(c[0] == 'systemctl' or 'up' in c for c in calls))
        self.assertEqual(any(c[0] == 'render-env.py' for c in calls), rendered)
        self.assertFalse((self.box.state / 'loaded').exists())
        self.assertFalse((host / f'opt/{slug}/render-env.py').exists())  # nothing extracted
        self.assertEqual((host / f'etc/{slug}/app.env').read_bytes(), PREVIOUS_APP_ENV)
        self.assertEqual((host / f'etc/{slug}/cron.env').read_bytes(), PREVIOUS_CRON_ENV)
        self.assertEqual(sorted(p.name for p in (host / f'etc/{slug}').iterdir()), ['app.env', 'cron.env'])

    def test_this_installer_refuses_a_c47_era_renderer_even_over_the_restored_legacy_secret(self):
        # Rollback A to c47db3b5 must use that release's own deploy.sh inline installer: this installer calls the runtime
        # renderer with --output-dir, which a c47-era render-env.py refuses (its main accepts only [staging|production]),
        # so the install stops at the pre-render, before load, extraction or any timer stop, and nothing live changes.
        c47_contract = ('import json, os, sys\n'
                        'with open(os.path.join(os.environ["SHIM_STATE"], "log"), "a") as log:\n'
                        '    log.write(json.dumps(["render-env.py"] + sys.argv[1:]) + "\\n")\n'
                        'argv = sys.argv[1:]\n'
                        'if len(argv) > 1 or (argv and argv[0] not in ("staging", "production")):\n'
                        '    print("Environment rendering failed; check JSON keys, values, IAM and connectivity.", file=sys.stderr)\n'
                        '    sys.exit(1)\n')
        _, result = self.install(48, {'work.ezil.registry-capacity': '48'}, running='48', renderer=c47_contract)
        self.assertRefusedBeforeLoad(result, 'Environment rendering failed', rendered=True)

    def test_compact_secret_with_a_pre_codec_runtime_is_refused_before_render_or_load(self):
        # A pre-codec renderer (no declaration) is refused before it runs, so it never renders the raw envelope.
        for count, labels in ((49, {'work.ezil.registry-capacity': '52'}), (1, None)):
            with self.subTest(count=count):
                self.setUp()
                _, result = self.install(0, labels, running='52', deployments=json.dumps(compact_registry(count)),
                                         renderer=renderer_stub(0, pre_codec=True))
                self.assertRefusedBeforeLoad(result, 'Runtime renderer cannot expand the compact release registry; '
                                                     'refused before install')

    def test_compact_secret_with_a_duplicated_or_missing_declaration_is_refused_before_render_or_load(self):
        for declarations in (0, 2):
            with self.subTest(declarations=declarations):
                self.setUp()
                _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52',
                                         deployments=json.dumps(compact_registry(49)), renderer=renderer_stub(declarations))
                self.assertRefusedBeforeLoad(result, 'Runtime renderer cannot expand the compact release registry; '
                                                     'refused before install')

    def test_declaring_renderer_that_still_writes_the_envelope_is_refused_before_load(self):
        # Its pre-rendered app.env holds the raw envelope: the rendered-path check of those bytes refuses before load.
        _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52',
                                 deployments=json.dumps(compact_registry(49)), renderer=renderer_stub(pre_codec=True))
        self.assertRefusedBeforeLoad(result, 'Invalid release registry', rendered=True)

    def test_envelope_with_a_valid_outer_shape_but_invalid_content_is_refused_before_load(self):
        # The secret-path guard only counts ten-element tuples; the pre-render's full validation refuses the rest.
        bad = compact_registry(49)
        bad['ap-south-1']['releases']['records'][3][2] = 'A' * 64  # uppercase digest: a non-canonical envelope
        for form in (bad, json.dumps(bad)):
            with self.subTest(form=type(form).__name__):
                self.setUp()
                _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52', deployments=form)
                self.assertRefusedBeforeLoad(result, 'Environment rendering failed', rendered=True)

    def test_compact_secret_installs_through_the_codec_renderer(self):
        deployments = compact_registry(49)
        rendered = RENDERER.render_lifecycle_deployments(deployments)  # the real expansion, exactly as app.env gets it
        self.assertEqual(len(json.loads(rendered)['ap-south-1']['releases']), 49)
        for form in (deployments, json.dumps(deployments)):
            with self.subTest(form=type(form).__name__):
                self.setUp()
                _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52', deployments=form)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(self.enabled()), 6)
                self.assertIn(f'{KEY}={rendered}\n'.encode(), self.assertInstalledFromThePreRender())
        for labels, running, message, early in (
                ({'work.ezil.registry-capacity': '48'}, '52', 'Image cannot read the live release registry', True),
                ({}, '52', 'Image cannot read the live release registry', True),
                ({'work.ezil.registry-capacity': '52'}, '48', 'Running app cannot read the live release registry', False)):
            with self.subTest(labels=labels, running=running):
                self.setUp()
                _, result = self.install(0, labels, running=running, deployments=json.dumps(deployments))
                if early:
                    self.assertRefusedBeforeLoad(result, message)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(message, result.stderr)
                    self.assertEqual(self.enabled(), [])

    def test_a_secret_written_after_the_render_has_no_effect(self):
        # The secret switches as soon as a timer stops; the installed files are still the pre-rendered bytes.
        deployments = compact_registry(49)
        changed = compact_registry(50)
        invalid = compact_registry(49, codec='release-registry/compact-2')
        for name, after in (('valid change', json.dumps({**SYNTHETIC, KEY: changed})),
                            ('invalid envelope', json.dumps({**SYNTHETIC, KEY: invalid})),
                            ('not JSON', '{not json')):
            with self.subTest(after=name):
                self.setUp()
                _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52', deployments=deployments,
                                         secret_after=after)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue((self.box.state / 'secret-switched').exists())
                installed = self.assertInstalledFromThePreRender()
                self.assertIn(f'{KEY}={RENDERER.render_lifecycle_deployments(deployments)}\n'.encode(), installed)
                self.assertNotIn(RENDERER.render_lifecycle_deployments(changed).encode(), installed)

    def test_a_secret_written_between_the_guard_and_the_render_is_refused_before_load(self):
        # The secret-path guard reads a legacy secret; the next read (the pre-render) sees a compact one. Every decision
        # is remade from the pre-rendered bytes, so each case is refused before load, extraction or any timer stop.
        compact = compact_registry(49)
        cases = (
            ('pre-codec renderer', 'staging', registry(1), renderer_stub(0, pre_codec=True), {}, 'Invalid release registry'),
            ('label 33', 'staging', registry(33), None, {'work.ezil.registry-capacity': '33'},
             'Image cannot read the live release registry; refused before install'),
            ('production', 'production', registry(1), None, {'work.ezil.registry-capacity': '52'}, 'Environment rendering failed'),
        )
        for name, environment, first, renderer, labels, message in cases:
            with self.subTest(case=name):
                self.setUp()
                values = PRODUCTION_SYNTHETIC if environment == 'production' else SYNTHETIC
                _, result = self.install(0, labels, running='52', deployments=json.dumps(first), renderer=renderer,
                                         environment=environment, secret_after=json.dumps({**values, KEY: compact}),
                                         switch_after_reads=1)
                slug = 'ezil-os-production' if environment == 'production' else 'ezil-os-staging'
                self.assertRefusedBeforeLoad(result, message, slug=slug, rendered=True)
                self.assertEqual((self.box.state / 'secret-reads').read_text(), '2')  # the guard's read, then the render's

    def test_runtime_renderer_that_is_not_one_regular_file_is_refused_before_render_or_load(self):
        for shape in ('duplicate', 'symlink'):
            with self.subTest(shape=shape):
                self.setUp()
                _, result = self.install(1, renderer_shape=shape)
                self.assertRefusedBeforeLoad(result, 'Invalid runtime renderer')

    def test_lifecycle_value_over_the_compose_line_bound_is_refused_before_load(self):
        def padded(size):
            base = {'ap-south-1': {'releases': [], 'pad': ''}}
            base['ap-south-1']['pad'] = 'x' * (size - len(json.dumps(base, separators=(',', ':'))))
            return base
        _, result = self.install(0, deployments=padded(65504))
        self.assertEqual(result.returncode, 0, result.stderr)
        line = [entry for entry in self.assertInstalledFromThePreRender().split(b'\n') if entry.startswith(KEY.encode() + b'=')][0]
        self.assertEqual(len(line), 65535)
        for form in (padded(65505), json.dumps(padded(65505), separators=(',', ':'))):
            with self.subTest(form=type(form).__name__):
                self.setUp()
                _, result = self.install(0, deployments=form)
                self.assertRefusedBeforeLoad(result, 'Environment rendering failed', rendered=True)

    def test_duplicate_keys_in_the_secret_are_refused_before_render_or_load(self):
        envelope = json.dumps({**SYNTHETIC, KEY: compact_registry(49)})
        cases = {
            'top level': envelope.replace('{', '{"CRON_SECRET": "synthetic-duplicate-never-log-1234567890", ', 1),
            'records in the envelope': envelope.replace('"records": [', '"records": [], "records": [', 1),
            'records in a string map': json.dumps({**SYNTHETIC, KEY: json.dumps(compact_registry(49)).replace(
                '"records": [', '"records": [], "records": [', 1)}),
            'non-finite number': envelope.replace('{', '{"EZIL_AWS_MAX_RUNNING_AP_SOUTH_1": NaN, ', 1),
        }
        for name, secret in cases.items():
            with self.subTest(case=name):
                self.setUp()
                self.assertNotEqual(secret, envelope)
                _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52', secret=secret)
                self.assertRefusedBeforeLoad(result, 'App secret JSON has a duplicate key or non-finite number')
                self.assertNotIn('synthetic-duplicate', result.stderr + result.stdout)

    def test_production_refuses_a_compact_secret_before_load_even_with_label_52_and_a_codec_renderer(self):
        _, result = self.install(0, {'work.ezil.registry-capacity': '52'}, running='52',
                                 deployments=json.dumps(compact_registry(49)), environment='production')
        self.assertRefusedBeforeLoad(result, 'Compact release registry is staging-only; refused before install',
                                     slug='ezil-os-production')
        self.assertEqual(self.box.calls()[-1][:2], ['aws', '--region'])  # the secret read was the last thing it did

    def test_production_legacy_secret_installs_unchanged(self):
        for count, labels, running in ((26, None, 'unavailable'), (49, {'work.ezil.registry-capacity': '52'}, '52')):
            with self.subTest(count=count):
                self.setUp()
                _, result = self.install(count, labels, running=running, environment='production')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(any(c[:2] == ['docker', 'load'] for c in self.box.calls()))
                self.assertInstalledFromThePreRender('production')

    def test_legacy_secret_needs_no_codec_renderer(self):
        # Legacy registries need no declaration: a pre-codec runtime renderer still installs them.
        _, result = self.install(49, {'work.ezil.registry-capacity': '52'}, running='52', renderer=renderer_stub(0, pre_codec=True))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.enabled()), 6)
        self.assertInstalledFromThePreRender()


class LabelTests(unittest.TestCase):
    def capacity(self, text, environment='staging'):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'aws-rebase-release.ts'
            path.write_text(text)
            return subprocess.run([sys.executable, '-', str(path), environment], input=LABEL[0], capture_output=True, text=True, timeout=30)

    def test_label_is_the_exact_source_constant(self):
        source = (HERE.parents[2] / 'app/src/server/lib/compute/aws-rebase-release.ts').read_text()
        result = self.capacity(source)
        self.assertEqual((result.returncode, result.stdout), (0, '52\n'))
        # The 52-record limit is staging-only: a production build carries the production declaration (48).
        self.assertEqual((self.capacity(source, 'production').returncode, self.capacity(source, 'production').stdout), (0, '48\n'))
        older = 'export const REBASE_RELEASE_REGISTRY_CAPACITY = 48;\n'  # a single-limit source (c47db3b5) labels 48 everywhere
        self.assertEqual((self.capacity(older).stdout, self.capacity(older, 'production').stdout), ('48\n', '48\n'))
        self.assertIn('--label "work.ezil.registry-capacity=$registry_capacity"', DEPLOY)
        for bad in ('', 'export const REBASE_RELEASE_REGISTRY_CAPACITY = 33;\nexport const REBASE_RELEASE_REGISTRY_CAPACITY = 33;\n',
                    'const REBASE_RELEASE_REGISTRY_CAPACITY = 33;\n', 'export const REBASE_RELEASE_REGISTRY_CAPACITY = 0;\n'):
            with self.subTest(bad=bad):
                self.assertNotEqual(self.capacity(bad).returncode, 0)


if __name__ == '__main__':
    unittest.main()
