"""Offline traces of deploy.sh and install-host.sh per OS_ENV (no AWS, Docker or systemd).

aws, docker, curl and systemctl are PATH shims that log their arguments. The
host script runs with /opt, /etc, /var/lib and /var/log (the D4 web-log
snapshot) rewritten under a temporary root and its root/arch check replaced,
so it never touches this machine.
"""
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest

HERE = Path(__file__).parent
CAPACITY_SOURCE = "app/src/server/lib/compute/aws-rebase-release.ts"
SHA = "0123456789abcdef0123456789abcdef01234567"
PROD_BUCKET = "ezil-main-prod-artifacts-452630323510-aps1"
HOST_IP = "203.0.113.10"
PROD_PIN = f"vpc-040bdd6e09e35425f\tezil-os-prod-host\tproduction\t{HOST_IP}"
JOBS = ("telemetry-maintenance", "sandbox-reap", "billing-session-sweep",
        "aws-stop-settle", "pool-replenish", "aws-reconcile")
AWS_JOBS = ("aws-stop-settle", "pool-replenish", "aws-reconcile")

SHIM = r'''#!/usr/bin/env python3
import json, os, pathlib, shutil, sys
name, args = pathlib.Path(sys.argv[0]).name, sys.argv[1:]
state = pathlib.Path(os.environ["SHIM_STATE"])
with open(state / "log", "a") as log:
    log.write(json.dumps([name] + args) + "\n")
def after(flag):
    return args[args.index(flag) + 1]
if name == "aws":
    if "describe-instances" in args:
        print(os.environ.get("FAKE_DESCRIBE", "None"))
    elif "send-command" in args:
        count = len(list(state.glob("payload-*.json")))
        shutil.copyfile(after("--parameters")[len("file://"):], state / f"payload-{count}.json")
        print("command-1")
    elif "get-command-invocation" in args:
        print("Success" if after("--query") == "Status" else os.environ.get("FAKE_SSM_STDOUT", ""))
    elif "get-secret-value" in args:  # the installer's registry capacity guard; never a real secret
        with open(state / "secret_ids", "a") as ids:
            ids.write(after("--secret-id") + "\n")
        print(json.dumps({"SecretString": json.dumps({"EZIL_AWS_LIFECYCLE_DEPLOYMENTS":
              os.environ.get("FAKE_DEPLOYMENTS", '{"ap-south-1":{"releases":[]}}')})}))
    elif args[3:5] == ["s3", "cp"]:
        bucket, key = args[5][len("s3://"):].split("/", 1)
        source = pathlib.Path(os.environ["FAKE_S3"], bucket, key)
        if not source.is_file():
            sys.exit(1)
        shutil.copyfile(source, args[6])
elif name == "docker":
    if args[:1] == ["build"]:
        context = pathlib.Path(args[-1])
        (state / 'built-dockerfile').write_bytes(pathlib.Path(after('--file')).read_bytes())
        fixture = context / 'app/provenance-fixture.txt'
        if fixture.exists():
            (state / 'built-fixture').write_bytes(fixture.read_bytes())
        (state / 'built-ignored').write_text(str((context / 'app/ignored.txt').exists()))
        if os.environ.get('MUTATE_DURING_BUILD'):
            pathlib.Path(os.environ['MUTATE_DURING_BUILD']).write_text('changed during build\n')
    if args[:1] == ["save"]:
        sys.stdout.write("image:" + args[1])
    elif args[:1] == ["load"]:
        (state / "loaded").write_bytes(sys.stdin.buffer.read())
    elif args[:2] == ["image", "inspect"]:
        if args[2] == 'sha256:' + '1' * 64:
            print('2' * 40)
            sys.exit(0)
        loaded = state / "loaded"
        if os.environ.get('FAKE_INSPECT_JSON') and loaded.exists():
            data = json.loads(os.environ['FAKE_INSPECT_JSON'])
            print(json.dumps(data) if after('--format') == '{{json .}}' else data['Architecture'])
            sys.exit(0)
        if not loaded.exists() or loaded.read_bytes() != ("image:" + args[2]).encode():
            sys.exit(1)
        print("amd64")
    elif args[:3] == ["compose", "version", "--short"]:
        print("2.39.4")
    elif args[:2] == ["container", "inspect"] and '--format' in args:
        print('ezil-os-staging:previous sha256:' + '1' * 64)
    elif "up" in args:
        if os.environ.get('FAKE_UP_CONSUMES_STDIN'):  # a compose child that drains the inline-bash script
            sys.stdin.buffer.read()
        with open(state / "log", "a") as log:
            log.write(json.dumps(["compose.env", pathlib.Path("compose.env").read_text()]) + "\n")
    elif "exec" in args:
        if os.environ.get('FAKE_EXEC_CONSUMES_STDIN'):  # real `compose exec -T` forwards stdin until end of file
            sys.stdin.buffer.read()
        if 'registryCapacity' in args[-1]:  # the installer's post-recreate capacity read of the running app
            sys.stdout.write(os.environ.get('FAKE_RUNNING_CAPACITY', 'unavailable'))
        else:
            print(os.environ['FAKE_SHA'] if 'process.stdout.write' in args[-1] else "Deployed SHA: " + os.environ["FAKE_SHA"])
elif name == "systemctl" and args[:1] in (["is-enabled"], ["is-active"]):
    # Unit state as the logged stop/enable/disable calls left it; FAKE_TIMER_STUCK names a unit that never starts.
    enabled = active = False
    for call in [json.loads(line) for line in (state / "log").read_text().splitlines()]:
        if call[:3] == ["systemctl", "enable", "--now"] and call[3] == args[1]:
            enabled = active = True
        elif call[:3] == ["systemctl", "disable", "--now"] and call[3] == args[1]:
            enabled = active = False
        elif call[:2] == ["systemctl", "stop"] and args[1] in call[2:]:
            active = False
    active = active and os.environ.get("FAKE_TIMER_STUCK") != args[1]
    print(("enabled" if enabled else "disabled") if args[0] == "is-enabled" else ("active" if active else "inactive"))
    sys.exit(0 if (enabled if args[0] == "is-enabled" else active) else 3)
elif name == "curl":
    if args[-1] == 'http://169.254.169.254/latest/api/token':
        print('fixture-imds-token')
        sys.exit(0)
    if args[-1] == 'http://169.254.169.254/latest/dynamic/instance-identity/document':
        reads = state / "identity-reads"
        count = int(reads.read_text()) + 1 if reads.exists() else 1
        reads.write_text(str(count))
        # FAKE_INSTANCE_IDENTITY_LATER: what the host reports from its second identity read on.
        late = os.environ.get('FAKE_INSTANCE_IDENTITY_LATER') if count > 1 else None
        print(late or os.environ.get('FAKE_INSTANCE_IDENTITY', json.dumps({'instanceId': 'i-014810524754b9ed0',
              'accountId': '452630323510', 'region': 'ap-south-1'})))
        sys.exit(0)
    pathlib.Path(after("--output")).write_text(os.environ.get("FAKE_HEALTH", ""))
    sys.stdout.write(after("--write-out").replace("%{http_code}", os.environ.get("FAKE_STATUS", "200"))
                     .replace("%{remote_ip}", os.environ.get("FAKE_REMOTE_IP", "203.0.113.10")))
'''

RENDER_ENV_STUB = r'''import json, os, pathlib, sys
with open(os.path.join(os.environ["SHIM_STATE"], "log"), "a") as log:
    log.write(json.dumps(["render-env.py"] + sys.argv[1:]) + "\n")
# As render-env.py does: write app.env and cron.env (the installer's registry guard rereads app.env) into
# --output-dir (the installer's private pre-render directory) or, without it, the environment's directory:
# <host>/opt/<slug> is the cwd, so <host>/etc/<slug> is that directory.
directory = (pathlib.Path(sys.argv[sys.argv.index("--output-dir") + 1]) if "--output-dir" in sys.argv
             else pathlib.Path.cwd().parents[1] / "etc" / pathlib.Path.cwd().name)
directory.mkdir(parents=True, exist_ok=True)
(directory / "app.env").write_text("EZIL_AWS_LIFECYCLE_DEPLOYMENTS=" + os.environ.get("FAKE_DEPLOYMENTS", '{"ap-south-1":{"releases":[]}}') + "\n")
(directory / "cron.env").write_text('CRON_SECRET="synthetic"\n')
print("\n".join(sorted(os.environ.get("FAKE_KEYS", "").split())))
'''


def rendered_once(calls):
    """The installer renders exactly once, into its private pre-render directory: returns that render's environment."""
    renders = [call for call in calls if call[:1] == ["render-env.py"]]
    assert len(renders) == 1 and len(renders[0]) == 4 and renders[0][2] == "--output-dir", renders
    return renders[0][1]


class Sandbox:
    """A temporary deploy tree, shim bin directory and fake S3 root."""

    def __init__(self, source=HERE):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.deploy = self.root / "repo/deploy/aws/os-staging"
        shutil.copytree(source, self.deploy, ignore=shutil.ignore_patterns("artifacts", "__pycache__"))
        (self.root / "repo/app").mkdir()
        # deploy.sh build reads the registry capacity from this exact source; the fixture commits the real file.
        capacity = self.root / "repo" / CAPACITY_SOURCE
        capacity.parent.mkdir(parents=True)
        shutil.copyfile(HERE.resolve().parents[2] / CAPACITY_SOURCE, capacity)
        (self.root / "repo/app/Dockerfile").write_text("FROM scratch\n")
        (self.root / "repo/app/.dockerignore").write_text("*\n")
        (self.root / "repo/.gitignore").write_text("app/ignored.txt\n")
        subprocess.run(['git', 'init', '-q', str(self.root / 'repo')], check=True)
        subprocess.run(['git', '-C', str(self.root / 'repo'), 'add', '.'], check=True)
        subprocess.run(['git', '-C', str(self.root / 'repo'), '-c', 'user.name=Offline Fixture',
                        '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], check=True)
        self.sha = subprocess.check_output(['git', '-C', str(self.root / 'repo'), 'rev-parse', 'HEAD'], text=True).strip()
        self.state = self.root / "state"
        self.bin = self.root / "bin"
        self.s3 = self.root / "s3"
        for directory in (self.state, self.bin, self.s3, self.root / "tmp"):
            directory.mkdir()
        for tool in ("aws", "docker", "curl", "systemctl"):
            (self.bin / tool).write_text(SHIM)
            (self.bin / tool).chmod(0o755)

    def close(self):
        self.temporary.cleanup()

    def environment(self, **extra):
        base = {key: value for key, value in os.environ.items()
                if not key.startswith(("OS_ENV", "OS_STAGING_", "OS_PRODUCTION_", "NEXT_PUBLIC_", "AWS_"))}
        base.update(PATH=f"{self.bin}:{os.environ['PATH']}", TMPDIR=str(self.root / "tmp"),
                    SHIM_STATE=str(self.state), FAKE_S3=str(self.s3), FAKE_SHA=SHA, GIT_SHA=self.sha,
                    OS_STAGING_PROMOTION_LEDGER=str(self.root / "absent-ledger.json"))
        base.update(extra)
        return base

    def calls(self):
        log = self.state / "log"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def payloads(self):
        return [json.loads(path.read_text())["commands"][0]
                for path in sorted(self.state.glob("payload-*.json"), key=lambda p: int(p.stem.split("-")[1]))]

    def deploy_sh(self, *args, **environment):
        return subprocess.run(["bash", str(self.deploy / "deploy.sh"), *args], capture_output=True, text=True,
                              env=self.environment(**environment), timeout=60)

    def fake_artifacts(self, directory, tag):
        directory.mkdir(parents=True, exist_ok=True)
        for suffix in ("tar.gz", "runtime.tar.gz"):
            (directory / f"{tag}.{suffix}").write_bytes(suffix.encode())
        environment = 'production' if directory.name == 'production' else 'staging'
        (directory / f'{tag}.source.json').write_text(json.dumps({
            'schema': 1, 'environment': environment, 'component': 'aws-app',
            'source': self.sha, 'tree': self.sha, 'source_archive_sha256': '0' * 64,
            'image': f'ezil-os-{environment}:{tag}',
            'artifacts': {f'{tag}.{s}': hashlib.sha256((directory / f'{tag}.{s}').read_bytes()).hexdigest()
                          for s in ('tar.gz', 'runtime.tar.gz')}}))
        with (directory / f"{tag}.sha256").open("w") as manifest:
            subprocess.run(["sha256sum", f"{tag}.tar.gz", f"{tag}.runtime.tar.gz"], cwd=directory, check=True,
                           stdout=manifest)

    # Host side: install-host.sh against fake S3 objects and a rewritten root.
    def publish(self, bucket, prefix, tag, image, runtime_dir):
        target = self.s3 / bucket / prefix
        target.mkdir(parents=True, exist_ok=True)
        (target / f"{tag}.tar.gz").write_bytes(gzip.compress(f"image:{image}:{tag}".encode()))
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode="w:gz") as archive:
            for path in sorted(runtime_dir.rglob("*")):
                name = path.relative_to(runtime_dir).as_posix()
                if name == "render-env.py":
                    data = RENDER_ENV_STUB.encode()
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
                elif path.is_file() and name in {"compose.yaml", "Caddyfile"} | {f"cron/{p.name}" for p in runtime_dir.glob("cron/*")}:
                    archive.add(path, name)
        (target / f"{tag}.runtime.tar.gz").write_bytes(bundle.getvalue())
        lines = [f"{hashlib.sha256((target / f'{tag}.{s}').read_bytes()).hexdigest()}  {tag}.{s}\n"
                 for s in ("tar.gz", "runtime.tar.gz")]
        (target / f"{tag}.sha256").write_text("".join(lines))

    def host_script(self, set_args, script=None):
        host = self.root / "host"
        for directory in ("opt", "etc/systemd/system", "var/lib", "var/log"):
            (host / directory).mkdir(parents=True, exist_ok=True)
        text = (script or self.deploy / "install-host.sh").read_text()
        guard = "[[ $EUID == 0 && $(uname -m) == x86_64 ]]"
        assert text.count(guard) == 1
        text = text.replace(guard, "true")
        for prefix in ("/opt/", "/etc/", "/var/lib/", "/var/log/"):
            count = text.count(prefix)
            text = text.replace(prefix, f"{host}{prefix}")
            assert text.count(f"{host}{prefix}") == count and str(host).count(prefix) == 0
        path = self.root / "host.sh"
        path.write_text("set -- " + " ".join(set_args) + "\n" + text)
        return host, path

    def install(self, set_args, script=None, **environment):
        host, path = self.host_script(set_args, script)
        result = subprocess.run(["bash", str(path)], capture_output=True, text=True, cwd=self.root,
                                env=self.environment(**environment), timeout=60)
        return host, result


def rendered_production(sandbox):
    output = sandbox.root / "rendered"
    subprocess.run(["python3", str(sandbox.deploy / "render-runtime.py"), str(sandbox.deploy), str(output)], check=True)
    return output


def tar_members(path):
    with tarfile.open(path) as archive:
        return sorted(member.name for member in archive.getmembers() if member.isfile())


class SandboxTestCase(unittest.TestCase):
    def setUp(self):
        self.box = Sandbox()
        self.addCleanup(self.box.close)


class RenderRuntimeTests(SandboxTestCase):
    def render(self):
        return subprocess.run(["python3", str(self.box.deploy / "render-runtime.py"), str(self.box.deploy),
                               str(self.box.root / "out")], capture_output=True, text=True)

    def test_production_runtime_names_hosts_and_paths(self):
        output = rendered_production(self.box)
        self.assertEqual(sorted(p.name for p in (output / "cron").iterdir()),
                         sorted(f"ezil-os-production-{job}.{kind}" for job in JOBS for kind in ("service", "timer")))
        for job in JOBS:
            service = (output / f"cron/ezil-os-production-{job}.service").read_text()
            staging = (self.box.deploy / f"cron/ezil-os-staging-{job}.service").read_text()
            self.assertIn(f" https://os-prod.ezil.work/api/cron/{job}\n", service)
            self.assertIn("EnvironmentFile=/etc/ezil-os-production/cron.env\n", service)
            # Only names change: schedules, limits and hardening stay identical.
            self.assertEqual(len(service.splitlines()), len(staging.splitlines()))
            timer = (output / f"cron/ezil-os-production-{job}.timer").read_text()
            self.assertIn(f"Unit=ezil-os-production-{job}.service\n", timer)
            self.assertEqual([l for l in timer.splitlines() if l.startswith("OnCalendar=")],
                             [l for l in (self.box.deploy / f"cron/ezil-os-staging-{job}.timer").read_text().splitlines()
                              if l.startswith("OnCalendar=")])
        compose = (output / "compose.yaml").read_text()
        self.assertIn("name: ezil-os-production\n", compose)
        self.assertIn("image: ezil-os-production:${OS_PRODUCTION_TAG:?Set OS_PRODUCTION_TAG}", compose)
        self.assertIn("path: /etc/ezil-os-production/app.env\n", compose)
        self.assertIn("\nos-prod.ezil.work, os.ezil.work {\n", (output / "Caddyfile").read_text())
        self.assertEqual((output / "render-env.py").read_bytes(), (self.box.deploy / "render-env.py").read_bytes())
        for path in output.rglob("*"):
            if path.is_file() and path.name != "render-env.py":
                self.assertNotIn("staging", path.read_text().lower(), path.name)

    def test_drifted_sources_fail_the_build(self):
        self.assertEqual(self.render().returncode, 0)  # Positive control.
        shutil.rmtree(self.box.root / "out")
        mutations = (
            ("cron/ezil-os-staging-extra.timer", None, "does not match the known job set"),
            ("Caddyfile", ("os-staging.ezil.work {", "os-staging.ezil.work:443 {"), "expected exactly one"),
            ("compose.yaml", ("    restart: unless-stopped\n    init: true",
                              "    restart: unless-stopped\n    init: true\n    # staging only"), "staging reference survived"),
        )
        for name, change, message in mutations:
            with self.subTest(name=name):
                path = self.box.deploy / name
                before = path.read_text() if path.exists() else None
                path.write_text("x\n" if change is None else before.replace(*change))
                result = self.render()
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                path.unlink() if before is None else path.write_text(before)
                shutil.rmtree(self.box.root / "out", ignore_errors=True)

    def test_production_caddyfile_carries_the_3mb_feedback_limit_only_for_that_route(self):
        # The 3 MB feedback-POST body limit must reach the production runtime generator, not only staging:
        # render-runtime.py copies the request_body blocks verbatim, changing only the site address.
        caddyfile = (rendered_production(self.box) / "Caddyfile").read_text()
        feedback = re.search(r"@feedback [^\n]*path /api/shell/feedback\n\s*request_body @feedback \{\n\s*max_size (\S+)\n", caddyfile)
        other = re.search(r"@other [^\n]*\n\s*request_body @other \{\n\s*max_size (\S+)\n", caddyfile)
        self.assertIsNotNone(feedback, "production Caddyfile has no feedback request_body block")
        self.assertIsNotNone(other, "production Caddyfile has no default request_body block")
        self.assertEqual(feedback.group(1), "3MB", "the feedback route must carry 3 MB in production")
        self.assertEqual(other.group(1), "2MB", "every other route must stay at 2 MB in production")
        # The 3 MB cap is scoped to the feedback route only: exactly one 3 MB and one 2 MB cap, no staging names.
        self.assertEqual(caddyfile.count("max_size 3MB"), 1)
        self.assertEqual(caddyfile.count("max_size 2MB"), 1)
        self.assertNotIn("os-staging", caddyfile)


class DeployScriptTests(SandboxTestCase):
    def test_os_env_is_strict(self):
        for value in ("prod", "Production", "preview"):
            with self.subTest(value=value):
                result = self.box.deploy_sh("smoke", OS_ENV=value)
                self.assertEqual(result.returncode, 1)
                self.assertIn("OS_ENV must be staging (the default) or production.", result.stderr)
        self.assertEqual(self.box.calls(), [])
        # Positive control: unset and explicit staging both reach the staging guard.
        for environment in ({}, {"OS_ENV": "staging"}):
            result = self.box.deploy_sh("smoke", **environment)
            self.assertIn("Set OS_STAGING_INSTANCE_ID.", result.stderr)

    def test_production_pins_its_instance(self):
        cases = (
            ({"OS_STAGING_INSTANCE_ID": "i-0123456789abcdef0"}, "Set OS_PRODUCTION_INSTANCE_ID.", False),
            ({"OS_PRODUCTION_INSTANCE_ID": "i-09012068d96166828"}, "Refusing the production database host.", False),
            ({"OS_PRODUCTION_INSTANCE_ID": "i-0123456789abcdef0",
              "FAKE_DESCRIBE": "vpc-0f6bc19fdfd4209aa\tezil-os-billing-staging-host\tbilling-staging\t198.51.100.7"}, "Refusing instance", True),
            ({"OS_PRODUCTION_INSTANCE_ID": "i-0123456789abcdef0",
              "FAKE_DESCRIBE": f"vpc-040bdd6e09e35425f\tezil-os-prod-host\tbilling-staging\t{HOST_IP}"}, "Refusing instance", True),
            ({"OS_PRODUCTION_INSTANCE_ID": "i-0123456789abcdef0",
              "FAKE_DESCRIBE": f"vpc-040bdd6e09e35425f\tezil-os-prod-host-2\tproduction\t{HOST_IP}"}, "Refusing instance", True),
            ({"OS_PRODUCTION_INSTANCE_ID": "i-0123456789abcdef0",
              "FAKE_DESCRIBE": "vpc-040bdd6e09e35425f\tezil-os-prod-host\tproduction"}, "Refusing instance", True),
        )
        for environment, message, described in cases:
            with self.subTest(message=message, environment=environment):
                (self.box.state / "log").unlink(missing_ok=True)
                result = self.box.deploy_sh("install", "v1", OS_ENV="production", **environment)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertEqual([c[5] for c in self.box.calls()], ["describe-instances"] if described else [])
        # Positive control: the exact pin sends the production installer.
        result = self.box.deploy_sh("install", "v1", OS_ENV="production", FAKE_DESCRIBE=PROD_PIN,
                                    OS_PRODUCTION_INSTANCE_ID="i-0123456789abcdef0",
                                    OS_STAGING_ARTIFACT_BUCKET="ezil-preview-artifacts-example")
        self.assertEqual(result.returncode, 0, result.stderr)
        send, = [c for c in self.box.calls() if "send-command" in c]
        self.assertIn("i-0123456789abcdef0", send)
        self.assertEqual(send[send.index("--comment") + 1], "OS production install")
        payload, = self.box.payloads()
        self.assertTrue(payload.startswith(f"bash <<'OS_STAGING_SSM'\nset -- v1 {PROD_BUCKET} production\n#!/usr/bin/env bash\n"))
        self.assertIn((self.box.deploy / "install-host.sh").read_text(), payload)

    def test_staging_refuses_production_instance_and_bucket(self):
        result = self.box.deploy_sh("install", "v1", OS_STAGING_INSTANCE_ID="i-0123456789abcdef0",
                                    FAKE_DESCRIBE="ezil-os-prod-host", OS_STAGING_ARTIFACT_BUCKET="b-staging")
        self.assertIn("Name contains prod", result.stderr)
        self.box.fake_artifacts(self.box.deploy / "artifacts", "v1")
        result = self.box.deploy_sh("upload", "v1", OS_STAGING_ARTIFACT_BUCKET=PROD_BUCKET)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Refusing a production bucket for staging.", result.stderr)
        self.assertEqual([c for c in self.box.calls() if "put-object" in c], [])
        # Positive control: a staging bucket uploads under the staging prefix.
        result = self.box.deploy_sh("upload", "v1", OS_STAGING_ARTIFACT_BUCKET="ezil-preview-artifacts-example")
        self.assertEqual(result.returncode, 0, result.stderr)
        puts = [(c[c.index("--bucket") + 1], c[c.index("--key") + 1]) for c in self.box.calls() if "put-object" in c]
        self.assertEqual(puts, [("ezil-preview-artifacts-example", f"os-staging/images/v1.{s}")
                                for s in ("tar.gz", "runtime.tar.gz", "source.json", "sha256")])

    def test_production_upload_uses_its_bucket_prefix_and_artifacts(self):
        self.box.fake_artifacts(self.box.deploy / "artifacts", "v1")  # A staging build of the same tag.
        result = self.box.deploy_sh("upload", "v1", OS_ENV="production")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Run build TAG first.", result.stderr)
        self.box.fake_artifacts(self.box.deploy / "artifacts/production", "v1")
        result = self.box.deploy_sh("upload", "v1", OS_ENV="production", OS_STAGING_ARTIFACT_BUCKET="b-staging")
        self.assertEqual(result.returncode, 0, result.stderr)
        puts = [(c[c.index("--bucket") + 1], c[c.index("--key") + 1]) for c in self.box.calls() if "put-object" in c]
        self.assertEqual(puts, [(PROD_BUCKET, f"os/images/v1.{s}") for s in ("tar.gz", "runtime.tar.gz", "sha256")])

    def test_build_inputs_and_bundles_per_environment(self):
        production = {"OS_ENV": "production", "NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work",
                      "NEXT_PUBLIC_SUPABASE_ANON_KEY": "anon", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY": "pk_live_x"}
        for change, message in (({"NEXT_PUBLIC_SUPABASE_URL": "https://13-203-99-168.sslip.io"}, "https://db.ezil.work"),
                                ({"NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY": "pk_test_x"}, "pk_live_")):
            result = self.box.deploy_sh("build", "v1", **{**production, **change})
            self.assertEqual(result.returncode, 1)
            self.assertIn(message, result.stderr)
        staging = {"NEXT_PUBLIC_SUPABASE_URL": "https://13-203-99-168.sslip.io",
                   "NEXT_PUBLIC_SUPABASE_ANON_KEY": "anon", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY": "pk_test_x"}
        for change in ({"NEXT_PUBLIC_SUPABASE_URL": "https://db.ezil.work"}, {"NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY": "pk_live_x"}):
            result = self.box.deploy_sh("build", "v1", **{**staging, **change})
            self.assertIn("Staging refuses the production API URL and Stripe live keys.", result.stderr)
        self.assertEqual([c for c in self.box.calls() if c[:2] == ["docker", "build"]], [])
        # Positive controls: each environment builds its own image and runtime bundle.
        for environment, image, artifacts, slug in ((production, "ezil-os-production", "artifacts/production", "ezil-os-production"),
                                                    (staging, "ezil-os-staging", "artifacts", "ezil-os-staging")):
            result = self.box.deploy_sh("build", "v1", **environment)
            self.assertEqual(result.returncode, 0, result.stderr)
            build = [c for c in self.box.calls() if c[:2] == ["docker", "build"]][-1]
            self.assertEqual(build[build.index("--tag") + 1], f"{image}:v1")
            bundle = self.box.deploy / artifacts / "v1.runtime.tar.gz"
            self.assertEqual(tar_members(bundle), sorted(["Caddyfile", "compose.yaml", "render-env.py"] +
                             [f"cron/{slug}-{job}.{kind}" for job in JOBS for kind in ("service", "timer")]))
            with tarfile.open(bundle) as archive:
                self.assertIn(f"name: {slug}\n", archive.extractfile("compose.yaml").read().decode())

    def test_smoke_hosts_and_sha_check(self):
        health = json.dumps({"ok": True, "sha": SHA})
        base = {"OS_ENV": "production", "OS_PRODUCTION_INSTANCE_ID": "i-0123456789abcdef0", "FAKE_DESCRIBE": PROD_PIN,
                "FAKE_SSM_STDOUT": f"Deployed SHA: {SHA}", "FAKE_HEALTH": health}
        for args, url in ((("smoke",), "https://os-prod.ezil.work/api/health"),
                          (("smoke", "public"), "https://os.ezil.work/api/health")):
            with self.subTest(args=args):
                (self.box.state / "log").unlink(missing_ok=True)
                result = self.box.deploy_sh(*args, **base)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([c[-1] for c in self.box.calls() if c[0] == "curl"], [url])
        # Another SHA, or the same SHA from another address (Vercel before cutover), fails the smoke.
        for change in ({"FAKE_HEALTH": json.dumps({"ok": True, "sha": "f" * 40})}, {"FAKE_REMOTE_IP": "76.76.21.21"},
                       {"FAKE_REMOTE_IP": ""}):
            with self.subTest(change=change):
                result = self.box.deploy_sh("smoke", "public", **{**base, **change})
                self.assertEqual(result.returncode, 1)
                self.assertIn("must return 200 from this instance's public IP with its deployed SHA", result.stderr)
        result = self.box.deploy_sh("smoke", **{**base, "FAKE_STATUS": "502"})
        self.assertEqual(result.returncode, 1)
        self.assertIn("/opt/ezil-os-production\n", self.box.payloads()[-1])
        # Staging keeps its no-argument contract and host.
        result = self.box.deploy_sh("smoke", "public", OS_STAGING_INSTANCE_ID="i-0123456789abcdef0")
        self.assertIn("smoke takes no argument.", result.stderr)
        (self.box.state / "log").unlink()
        result = self.box.deploy_sh("smoke", OS_STAGING_INSTANCE_ID="i-0123456789abcdef0", FAKE_DESCRIBE="ezil-os-billing-staging-host")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c[-1] for c in self.box.calls() if c[0] == "curl"], ["https://os-staging.ezil.work/api/health"])
        self.assertTrue(self.box.payloads()[-1].startswith(
            "bash <<'OS_STAGING_SSM'\nset -euo pipefail\nset +x\ncd /opt/ezil-os-staging\nexec 9>deploy.lock\n"))


class InstallHostTests(SandboxTestCase):
    def publish_production(self):
        self.box.publish(PROD_BUCKET, "os/images", "v1", "ezil-os-production", rendered_production(self.box))

    def timers(self):
        return [(c[1], c[-1]) for c in self.box.calls() if c[0] == "systemctl" and c[1] in ("enable", "disable")]

    def test_production_runs_only_non_aws_timers_by_default(self):
        self.publish_production()
        (self.box.root / "host/var/lib/ezil-os-production").mkdir(parents=True)
        (self.box.root / "host/var/lib/ezil-os-production/bootstrap.done").touch()
        host, result = self.box.install(["v1", PROD_BUCKET, "production"], FAKE_KEYS="CRON_SECRET STRIPE_SECRET")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("AWS computer timers stay disabled", result.stdout)
        self.assertEqual(self.timers(), [("disable" if job in AWS_JOBS else "enable", f"ezil-os-production-{job}.timer")
                                         for job in JOBS])
        self.assertEqual(rendered_once(self.box.calls()), "production")
        self.assertIn(["compose.env", "OS_PRODUCTION_TAG=v1\n"], self.box.calls())
        self.assertEqual(sorted(p.name for p in (host / "etc/systemd/system").iterdir()),
                         sorted(f"ezil-os-production-{job}.{kind}" for job in JOBS for kind in ("service", "timer")))
        self.assertIn("os-prod.ezil.work, os.ezil.work {", (host / "opt/ezil-os-production/Caddyfile").read_text())
        # Positive control: once the secret configures AWS computers, all six run.
        (self.box.state / "log").unlink()
        _, result = self.box.install(["v1", PROD_BUCKET, "production"], FAKE_KEYS="CRON_SECRET EZIL_AWS_COMPUTERS_ENABLED")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("AWS computer timers stay disabled", result.stdout)
        self.assertEqual(self.timers(), [("enable", f"ezil-os-production-{job}.timer") for job in JOBS])

    def test_production_host_refusals(self):
        self.publish_production()
        host, result = self.box.install(["v1", PROD_BUCKET, "production"])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("bootstrap.done is missing", result.stderr)
        (host / "var/lib/ezil-os-production").mkdir()
        (host / "var/lib/ezil-os-production/bootstrap.done").touch()
        (host / "var/lib/ezil-os-staging").mkdir()
        _, result = self.box.install(["v1", PROD_BUCKET, "production"])
        self.assertIn("this host carries", result.stderr)
        self.assertFalse(any(c[0] == "docker" for c in self.box.calls()))
        (host / "var/lib/ezil-os-staging").rmdir()
        # A staging bundle (staging unit names) never installs on production.
        self.box.publish(PROD_BUCKET, "os/images", "v2", "ezil-os-production", self.box.deploy)
        _, result = self.box.install(["v2", PROD_BUCKET, "production"])
        self.assertIn("Invalid runtime bundle", result.stderr)
        # Nor does a staging image under a production tag.
        self.box.publish(PROD_BUCKET, "os/images", "v3", "ezil-os-staging", self.box.root / "rendered")
        _, result = self.box.install(["v3", PROD_BUCKET, "production"])
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(["compose.env", "OS_PRODUCTION_TAG=v3\n"], self.box.calls())
        # Positive control.
        _, result = self.box.install(["v1", PROD_BUCKET, "production"])
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_staging_enables_every_timer_and_refuses_a_production_host(self):
        self.box.publish("b-staging", "os-staging/images", "v1", "ezil-os-staging", self.box.deploy)
        host, result = self.box.install(["v1", "b-staging", "staging"], FAKE_KEYS="CRON_SECRET")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.timers(), [("enable", f"ezil-os-staging-{job}.timer") for job in JOBS])
        self.assertEqual(rendered_once(self.box.calls()), "staging")
        self.assertIn(["compose.env", "OS_STAGING_TAG=v1\n"], self.box.calls())
        (host / "var/lib/ezil-os-production").mkdir()
        _, result = self.box.install(["v1", "b-staging", "staging"])
        self.assertIn("this host carries", result.stderr)


class LegacyStagingTests(SandboxTestCase):
    def test_generated_legacy_install_keeps_two_arguments_and_no_receipt(self):
        self.box.publish('fixture-staging', 'os-staging/images', 'old', 'ezil-os-staging', self.box.deploy)
        result = self.box.deploy_sh('install', 'old', OS_STAGING_INSTANCE_ID='i-0123456789abcdef0',
                                   OS_STAGING_ARTIFACT_BUCKET='fixture-staging', FAKE_DESCRIBE='staging')
        self.assertEqual(result.returncode, 0, result.stderr)
        body = '\n'.join(self.box.payloads()[-1].splitlines()[1:-1]) + '\n'
        self.assertTrue(body.startswith('set -- old fixture-staging staging\n'))
        self.assertNotIn('verify_install_source() {', body)
        path = self.box.root / 'legacy.sh'
        path.write_text(body)
        _, result = self.box.install([], script=path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Installed TAG: old', result.stdout)
        self.assertEqual(rendered_once(self.box.calls()), 'staging')
        enabled = [c[3] for c in self.box.calls() if c[:3] == ['systemctl', 'enable', '--now']]
        self.assertEqual(enabled, [f'ezil-os-staging-{j}.timer' for j in JOBS])
        self.assertFalse(any('.source.json' in ' '.join(c) for c in self.box.calls()))

    def test_legacy_checksum_failure_stops_before_load_or_timer_changes(self):
        self.box.publish('fixture-staging', 'os-staging/images', 'old', 'ezil-os-staging', self.box.deploy)
        (self.box.s3 / 'fixture-staging/os-staging/images/old.tar.gz').write_bytes(b'changed')
        _, result = self.box.install(['old', 'fixture-staging'])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Checksum mismatch', result.stderr)
        self.assertFalse(any(c[:2] == ['docker', 'load'] or c[0] == 'systemctl' for c in self.box.calls()))

    def test_legacy_staging_refuses_production_or_missing_host_name(self):
        for name in ('prod-host', 'None', ''):
            result = self.box.deploy_sh('install', 'old', OS_STAGING_INSTANCE_ID='i-0123456789abcdef0',
                                       OS_STAGING_ARTIFACT_BUCKET='fixture-staging', FAKE_DESCRIBE=name)
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any('send-command' in c for c in self.box.calls()))

    def test_install_refuses_pending_or_unreadable_ledger_before_any_aws_call(self):
        # Cooperative fence only: it guards this checkout's deploy.sh, not raw SSM or older checkouts.
        ledger = self.box.root / 'ledger.json'
        environment = dict(OS_STAGING_INSTANCE_ID='i-0123456789abcdef0', OS_STAGING_ARTIFACT_BUCKET='fixture-staging',
                           FAKE_DESCRIBE='staging', OS_STAGING_PROMOTION_LEDGER=str(ledger))
        for content in (json.dumps({'entries': [{'state': 'completed'}, {'state': 'pending'}]}), '{not json'):
            ledger.write_text(content)
            for command in (('install', 'old'), ('install-verified', 'old', SHA, '0' * 64)):
                result = self.box.deploy_sh(*command, **environment)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('pending operation', result.stderr)
        self.assertEqual(self.box.calls(), [])
        self.box.publish('fixture-staging', 'os-staging/images', 'old', 'ezil-os-staging', self.box.deploy)
        ledger.write_text(json.dumps({'entries': [{'state': 'pending'}, {'state': 'completed'}]}))
        self.assertEqual(self.box.deploy_sh('install', 'old', **environment).returncode, 0)

    # os-union merge: staging's `test_staging_tooling_refuses_production_selection` was DROPPED — it asserted
    # OS_ENV=production is refused ("targets staging only"), which directly contradicts main's retained
    # OS_ENV=production profile (covered by DeployScriptTests/InstallHostTests). See the promotion report.


if __name__ == '__main__':
    unittest.main()
