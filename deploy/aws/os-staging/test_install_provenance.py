"""Execute the generated verified SSM payload locally with cloud/system shims."""
import gzip
import hashlib
import io
import json
import subprocess
import tarfile
import unittest

from test_deploy_tooling import JOBS, SandboxTestCase

BUCKET = 'ezil-main-preview-artifacts-452630323510-aps1'
HOST = 'i-014810524754b9ed0'
HOST_PIN = 'vpc-0f6bc19fdfd4209aa\tezil-os-billing-staging-host\tbilling-staging'
WRAPPER_OPEN = "cat >\"$f\" <<'OS_STAGING_SSM'\n"
WRAPPER_CLOSE = "\nOS_STAGING_SSM\n"
ISOLATED_SHA_READ = """exec -T web node -e 'process.stdout.write(process.env.EZIL_GIT_SHA || "")' </dev/null)"""


def split_payload(payload):
    """deploy.sh's file-backed install-verified command: (wrapper head, installer body, wrapper tail)."""
    assert payload.count(WRAPPER_OPEN) == 1 and payload.count(WRAPPER_CLOSE) == 1, payload[:200]
    head, rest = payload.split(WRAPPER_OPEN)
    body, tail = rest.split(WRAPPER_CLOSE)
    return head + WRAPPER_OPEN, body, tail


class VerifiedInstallTests(SandboxTestCase):
    def prepare(self, *, source=None, label=None, runtime_sha=None, tag='v1', public_config=None, oci=False, bad_oci_config=False):
        source = source or self.box.sha
        self.box.publish(BUCKET, 'os-staging/images', tag, 'ezil-os-staging', self.box.deploy)
        directory = self.box.s3 / BUCKET / 'os-staging/images'
        config = {'architecture': 'amd64', 'os': 'linux', 'config': {
            'Labels': {'org.opencontainers.image.revision': label or source},
            'Env': ['EZIL_GIT_SHA=' + (runtime_sha or source)]}}
        if public_config is not None:
            from public_config import fingerprint
            config['config']['Labels']['work.ezil.public-config-sha256'] = fingerprint(public_config)
        raw = json.dumps(config).encode()
        image_id = hashlib.sha256(raw).hexdigest()
        config_name = ('blobs/sha256/' + image_id) if oci else image_id + '.json'
        members = {config_name: raw, 'manifest.json': json.dumps([
            {'Config': config_name, 'RepoTags': ['ezil-os-staging:' + tag], 'Layers': []}]).encode()}
        descriptor = None
        if oci:
            from install_receipt import OCI_CONFIG, OCI_IMAGE, OCI_INDEX

            def blob(value):
                data = json.dumps(value).encode()
                digest = hashlib.sha256(data).hexdigest()
                members['blobs/sha256/' + digest] = data
                return {'digest': 'sha256:' + digest, 'size': len(data), 'mediaType': value['mediaType']}

            config_reference = '0' * 64 if bad_oci_config else image_id
            manifest = blob({'schemaVersion': 2, 'mediaType': OCI_IMAGE, 'layers': [],
                             'config': {'digest': 'sha256:' + config_reference, 'size': len(raw), 'mediaType': OCI_CONFIG}})
            descriptor = blob({'schemaVersion': 2, 'mediaType': OCI_INDEX,
                               'manifests': [{**manifest, 'platform': {'architecture': 'amd64', 'os': 'linux'}}]})
            members['index.json'] = json.dumps({'schemaVersion': 2, 'manifests': [
                {**descriptor, 'annotations': {'org.opencontainers.image.ref.name': tag}}]}).encode()
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w') as tar:
            for name, data in members.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                tar.addfile(entry, io.BytesIO(data))
        (directory / (tag + '.tar.gz')).write_bytes(gzip.compress(archive.getvalue()))
        hashes = {tag + '.' + s: hashlib.sha256((directory / (tag + '.' + s)).read_bytes()).hexdigest()
                  for s in ('tar.gz', 'runtime.tar.gz')}
        (directory / (tag + '.sha256')).write_text(''.join(f'{v}  {k}\n' for k, v in hashes.items()))
        receipt = {'schema': 1, 'source': source, 'environment': 'staging', 'component': 'aws-app',
                   'image': 'ezil-os-staging:' + tag, 'artifacts': hashes}
        if public_config is not None:
            receipt['public_config'] = public_config
        path = directory / (tag + '.source.json')
        path.write_text(json.dumps(receipt))
        self.loaded = {'Id': 'sha256:' + image_id, 'Architecture': 'amd64', 'Os': 'linux', 'Config': config['config']}
        if descriptor is not None:
            self.loaded.update(Id=descriptor['digest'], Descriptor=descriptor)
        self.directory = directory
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def deploy(self, receipt_hash, source=None, ssm_stdout=None):
        source = source or self.box.sha
        if ssm_stdout is None:
            ssm_stdout = f'Installed TAG: v1\nDeployed SHA: {source}'
        # deploy.sh's real embedding logic, but only a fake send-command and a fake invocation stdout.
        return self.box.deploy_sh('install-verified', 'v1', source, receipt_hash,
                                  OS_STAGING_INSTANCE_ID=HOST, OS_STAGING_ARTIFACT_BUCKET=BUCKET,
                                  FAKE_DESCRIBE=HOST_PIN, FAKE_SSM_STDOUT=ssm_stdout)

    def install(self, receipt_hash, source=None, transport='file', unfixed_installer=False, **extra):
        """Run the generated payload. 'file' executes deploy.sh's own SSM command (file-backed launch) under sh;
        'stdin' feeds the installer to bash on its stdin, as the earlier transport and the fixed document do."""
        source = source or self.box.sha
        result = self.deploy(receipt_hash, source)
        self.assertEqual(result.returncode, 0, result.stderr)
        head, body, tail = split_payload(self.box.payloads()[-1])
        digest = hashlib.sha256((body + '\n').encode()).hexdigest()
        self.assertEqual(tail.count(digest), 1)
        if unfixed_installer:  # f3c117b0's runtime SHA read, without its stdin isolation
            self.assertEqual(body.count(ISOLATED_SHA_READ), 1)
            body = body.replace(ISOLATED_SHA_READ, ISOLATED_SHA_READ.replace(" </dev/null)", ")"))
        generated = self.box.root / 'generated.sh'
        generated.write_text(body + '\n')
        _, host_path = self.box.host_script([], script=generated)
        rewritten = host_path.read_text()
        environment = self.box.environment(FAKE_INSPECT_JSON=json.dumps(self.loaded), **{'FAKE_SHA': source, **extra})
        if transport == 'stdin':
            command, extra_run = ['bash'], {'input': rewritten}
        else:
            # The rewritten host paths change the body, so its digest is replaced in deploy.sh's own wrapper.
            wrapper = self.box.root / 'ssm-command.sh'
            wrapper.write_text(head + rewritten + WRAPPER_CLOSE +
                               tail.replace(digest, hashlib.sha256((rewritten + '\n').encode()).hexdigest()))
            command, extra_run = ['sh', str(wrapper)], {'stdin': subprocess.DEVNULL}
        result = subprocess.run(command, capture_output=True, text=True, cwd=self.box.root, env=environment,
                                timeout=60, **extra_run)
        return self.box.root / 'host', result

    def test_verified_install_accepts_bound_archives_and_loaded_image(self):
        receipt = self.prepare()
        _, result = self.install(receipt)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Installed TAG: v1', result.stdout)
        self.assertTrue(any('up' in c for c in self.box.calls()))

    def test_verified_install_accepts_digest_verified_containerd_oci_index(self):
        receipt = self.prepare(oci=True)
        _, result = self.install(receipt)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Installed TAG: v1', result.stdout)

    def test_oci_index_with_a_mismatched_config_stops_before_load(self):
        receipt = self.prepare(oci=True, bad_oci_config=True)
        _, result = self.install(receipt)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('OCI image config differs', result.stderr)
        self.assertFalse(any(c[:2] == ['docker', 'load'] for c in self.box.calls()))

    def test_oci_load_requires_exact_observed_descriptor_before_replacing_app(self):
        receipt = self.prepare(oci=True)
        self.loaded['Descriptor']['size'] += 1
        _, result = self.install(receipt)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Loaded OCI descriptor differs', result.stderr)
        self.assertFalse(any('up' in c for c in self.box.calls()))

    def test_receipt_and_artifact_mismatches_stop_before_docker_load(self):
        for case in ('missing', 'hash', 'source', 'environment', 'tag', 'tar.gz', 'runtime.tar.gz'):
            with self.subTest(case=case):
                receipt = self.prepare()
                path = self.directory / 'v1.source.json'
                if case == 'missing':
                    path.unlink()
                elif case == 'hash':
                    receipt = '0' * 64
                elif case in ('tar.gz', 'runtime.tar.gz'):
                    (self.directory / ('v1.' + case)).write_bytes(b'changed after approval')
                else:
                    data = json.loads(path.read_text())
                    data[{'source': 'source', 'environment': 'environment', 'tag': 'image'}[case]] = {
                        'source': 'f' * 40, 'environment': 'production', 'tag': 'ezil-os-staging:v2'}[case]
                    path.write_text(json.dumps(data))
                    receipt = hashlib.sha256(path.read_bytes()).hexdigest()
                (self.box.state / 'log').unlink(missing_ok=True)
                _, result = self.install(receipt)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(any(c[:2] == ['docker', 'load'] or 'up' in c for c in self.box.calls()))

    def test_false_image_revision_or_runtime_sha_stops_before_load(self):
        for kw in ({'label': 'f' * 40}, {'runtime_sha': 'f' * 40}):
            receipt = self.prepare(**kw)
            _, result = self.install(receipt)
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(c[:2] == ['docker', 'load'] for c in self.box.calls()))

    def test_loaded_image_substitution_stops_before_replacing_app(self):
        receipt = self.prepare()
        self.loaded['Id'] = 'sha256:' + '0' * 64
        _, result = self.install(receipt)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Loaded image ID differs', result.stderr)
        self.assertFalse(any('up' in c for c in self.box.calls()))

    def assert_completed(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.rstrip('\n').split('\n')[-2:], ['Installed TAG: v1', 'Deployed SHA: ' + self.box.sha])
        calls = self.box.calls()
        enabled = {c[3] for c in calls if c[:3] == ['systemctl', 'enable', '--now']}
        self.assertEqual(enabled, {f'ezil-os-staging-{j}.timer' for j in JOBS})
        # Runtime SHA read, running capacity read, footer.
        self.assertEqual(len([c for c in calls if c[0] == 'docker' and 'exec' in c]), 3)

    def test_stdin_transport_reproduces_the_swallowed_install_and_deploy_rejects_it(self):
        # H1 (2026-12-06): f3c117b0's installer on bash's stdin, compose exec draining it, ends rc 0 at the web log
        # snapshot with no timer restore and no footer. deploy.sh must not report that as an install.
        receipt = self.prepare()
        _, result = self.install(receipt, transport='stdin', unfixed_installer=True, FAKE_EXEC_CONSUMES_STDIN='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('Installed TAG:', result.stdout)
        self.assertNotIn('Deployed SHA:', result.stdout)
        self.assertIn('Web log snapshot: ', result.stdout)
        self.assertFalse(any(c[:2] == ['systemctl', 'enable'] for c in self.box.calls()))
        rejected = self.deploy(receipt, ssm_stdout=result.stdout)
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn('Verified install has no exact footer', rejected.stderr)

    def test_file_launch_completes_when_compose_children_drain_stdin(self):
        drains = ({'FAKE_EXEC_CONSUMES_STDIN': '1'}, {'FAKE_UP_CONSUMES_STDIN': '1'},
                  {'FAKE_EXEC_CONSUMES_STDIN': '1', 'FAKE_UP_CONSUMES_STDIN': '1'})
        for unfixed in (False, True):  # the launch alone protects the installer, isolated or not
            for drain in drains:
                with self.subTest(unfixed_installer=unfixed, drain=sorted(drain)):
                    receipt = self.prepare()
                    (self.box.state / 'log').unlink(missing_ok=True)
                    _, result = self.install(receipt, unfixed_installer=unfixed, **drain)
                    self.assert_completed(result)
                    accepted = self.deploy(receipt, ssm_stdout=result.stdout)
                    self.assertEqual(accepted.returncode, 0, accepted.stderr)

    def test_stdin_transport_isolates_the_runtime_sha_read(self):
        # The reviewed fixed document still feeds the installer on bash's stdin: the runtime SHA read must not drain it.
        receipt = self.prepare()
        _, result = self.install(receipt, transport='stdin', FAKE_EXEC_CONSUMES_STDIN='1')
        self.assert_completed(result)

    def test_file_launch_mismatch_still_fails_without_timer_restore(self):
        receipt = self.prepare()
        _, result = self.install(receipt, FAKE_SHA='f' * 40, FAKE_EXEC_CONSUMES_STDIN='1', FAKE_UP_CONSUMES_STDIN='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Runtime SHA mismatch; release owner must recover', result.stderr)
        self.assertNotIn('Installed TAG:', result.stdout)
        self.assertFalse(any(c[:2] == ['systemctl', 'enable'] for c in self.box.calls()))

    def test_file_launch_refuses_a_payload_that_differs_from_its_digest(self):
        receipt = self.prepare()
        self.assertEqual(self.deploy(receipt).returncode, 0)
        head, body, tail = split_payload(self.box.payloads()[-1])
        wrapper = self.box.root / 'ssm-command.sh'
        wrapper.write_text(head + body.replace('set -euo pipefail', 'set -uo pipefail', 1) + WRAPPER_CLOSE + tail)
        (self.box.state / 'log').unlink(missing_ok=True)
        result = subprocess.run(['sh', str(wrapper)], capture_output=True, text=True, cwd=self.box.root,
                                env=self.box.environment(), stdin=subprocess.DEVNULL, timeout=60)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.box.calls(), [])
        self.assertEqual(list((self.box.root / 'tmp').iterdir()), [])

    def test_deploy_requires_the_exact_ordered_footer(self):
        receipt = self.prepare()
        sha = self.box.sha
        good = f'KEY_A\nWeb log snapshot: /var/log/x\nInstalled TAG: v1\nDeployed SHA: {sha}'
        self.assertEqual(self.deploy(receipt, ssm_stdout=good).returncode, 0)
        self.assertEqual(self.deploy(receipt, ssm_stdout=good + '\n\n').returncode, 0)
        for case, stdout in {
                'empty': '', 'cut short': 'KEY_A\nWeb log snapshot: /var/log/x',
                'no sha line': 'Installed TAG: v1', 'reversed': f'Deployed SHA: {sha}\nInstalled TAG: v1',
                'wrong tag': f'Installed TAG: v2\nDeployed SHA: {sha}', 'wrong sha': 'Installed TAG: v1\nDeployed SHA: ' + 'f' * 40,
                'undefined sha': 'Installed TAG: v1\nDeployed SHA: undefined',
                'duplicate tag': f'Installed TAG: v1\nInstalled TAG: v1\nDeployed SHA: {sha}',
                'duplicate sha': f'Deployed SHA: {sha}\nInstalled TAG: v1\nDeployed SHA: {sha}',
                'trailing line': f'Installed TAG: v1\nDeployed SHA: {sha}\nlater',
                'padded': f'Installed TAG: v1 \nDeployed SHA: {sha}'}.items():
            with self.subTest(case=case):
                result = self.deploy(receipt, ssm_stdout=stdout)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Verified install has no exact footer', result.stderr)

    def test_runtime_mismatch_fails_with_recovery_message(self):
        receipt = self.prepare()
        units = self.box.root / 'host/etc/systemd/system'
        units.mkdir(parents=True, exist_ok=True)
        for job in JOBS:
            (units / f'ezil-os-staging-{job}.timer').touch()
        _, result = self.install(receipt, FAKE_SHA='f' * 40)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Runtime SHA mismatch; release owner must recover', result.stderr)
        self.assertNotIn('Installed TAG:', result.stdout)
        self.assertNotIn('Deployed SHA:', result.stdout)
        self.assertIn('Candidate: image=ezil-os-staging:v1 source=' + self.box.sha, result.stderr)
        self.assertIn('Previous observed: image=ezil-os-staging:previous source=' + '2' * 40, result.stderr)
        self.assertIn('image_id=sha256:' + '1' * 64, result.stderr)
        self.assertIn('stopped timers remain stopped. No automatic rollback', result.stderr)
        calls = self.box.calls()
        self.assertEqual(len([c for c in calls if c[0] == 'docker' and 'up' in c]), 1)
        stopped = [c for c in calls if c[:2] == ['systemctl', 'stop']]
        self.assertEqual({c[2] for c in stopped}, {f'ezil-os-staging-{j}.timer' for j in JOBS})
        up = next(i for i, c in enumerate(calls) if c[0] == 'docker' and 'up' in c)
        self.assertTrue(all(calls.index(c) < up for c in stopped))
        self.assertFalse(any(c[:2] == ['systemctl', 'enable'] for c in calls))

    def test_verified_entry_refuses_production_or_missing_approval(self):
        for args, env in [(('install-verified', 'v1'), {}),
                          (('install-verified', 'v1', self.box.sha, '0' * 64), {'OS_ENV': 'production'})]:
            result = self.box.deploy_sh(*args, **env)
            self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.box.calls(), [])

    def test_wrong_instance_vpc_or_bucket_never_sends_install(self):
        for change in ({'OS_STAGING_INSTANCE_ID': 'i-0123456789abcdef0'},
                       {'FAKE_DESCRIBE': HOST_PIN.replace('vpc-0f6bc19fdfd4209aa', 'vpc-00000000')},
                       {'OS_STAGING_ARTIFACT_BUCKET': 'other-staging'}):
            env = {'OS_STAGING_INSTANCE_ID': HOST, 'OS_STAGING_ARTIFACT_BUCKET': BUCKET,
                   'FAKE_DESCRIBE': HOST_PIN, **change}
            result = self.box.deploy_sh('install-verified', 'v1', self.box.sha, '0' * 64, **env)
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any('send-command' in c for c in self.box.calls()))

    def test_a_sixth_positional_argument_on_the_verified_path_is_refused_before_host_changes(self):
        # deploy.sh passes five positional arguments on the verified path and the fixed document four; a smuggled
        # sixth must be refused by the source-provenance arg-count guard before any host-changing command runs.
        script = self.box.root / 'with_verifier_stub.sh'
        script.write_text('verify_install_source() { :; }\n' + (self.box.deploy / 'install-host.sh').read_text())
        _, result = self.box.install(['v1', BUCKET, 'staging', 'a' * 40, 'b' * 64, 'extra'], script=script)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('Installed TAG', result.stdout)
        self.assertEqual(self.box.calls(), [])


if __name__ == '__main__':
    unittest.main()
