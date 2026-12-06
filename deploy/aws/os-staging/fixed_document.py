#!/usr/bin/env python3
"""Render the fixed installer document for review. Never calls AWS or creates it."""
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
INSTANCE_ID = 'i-014810524754b9ed0'
# Must equal install-host.sh's jobs; staging enables all six.
TIMERS = ('telemetry-maintenance', 'sandbox-reap', 'billing-session-sweep', 'aws-stop-settle', 'pool-replenish', 'aws-reconcile')
DELIMITER = 'OS_FIXED_INSTALLER'
# POSIX sh (also bash): the pinned host's IMDS identity; refuses without printing the token or document.
IDENTITY_CHECK = '''identity_token=$(curl --noproxy '*' --fail --silent --show-error --connect-timeout 3 --max-time 5 --request PUT --header 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)
identity=$(curl --noproxy '*' --fail --silent --show-error --connect-timeout 3 --max-time 5 --header "X-aws-ec2-metadata-token: $identity_token" http://169.254.169.254/latest/dynamic/instance-identity/document)
unset identity_token
python3 - "$identity" <<'OS_INSTANCE_IDENTITY_PY'
import json, sys
identity = json.loads(sys.argv[1])
expected = {'instanceId': ''' + repr(INSTANCE_ID) + ''', 'accountId': '452630323510', 'region': 'ap-south-1'}
if any(identity.get(key) != value for key, value in expected.items()):
    raise SystemExit('Fixed installer refused instance/account/region identity')
OS_INSTANCE_IDENTITY_PY
unset identity
'''


def verified_marker(tag, source):
    """The last line of a completed install: printed only after the six timers and the host identity were re-read."""
    return f'OS_STAGING_VERIFIED instance={INSTANCE_ID} tag={tag} source={source} timers={",".join(TIMERS)} state=enabled+active'


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def document_digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def definition(directory=HERE):
    verifier = (directory / 'install_receipt.py').read_text()
    installer = (directory / 'install-host.sh').read_text()
    # SSM Agent ENV_VAR interpolation avoids substituting untrusted parameter
    # text into shell code. Older agents fail closed on the required variables.
    body = '''set -euo pipefail
set +x
: "${SSM_Tag:?SSM Agent ENV_VAR support required}"
: "${SSM_SourceSha:?}"
: "${SSM_ReceiptSha256:?}"
''' + IDENTITY_CHECK + '''verify_install_source() {
python3 - "$@" <<'OS_SOURCE_RECEIPT_PY'
''' + verifier + '''
OS_SOURCE_RECEIPT_PY
}
set -- "$SSM_Tag" ezil-main-preview-artifacts-452630323510-aps1 "$SSM_SourceSha" "$SSM_ReceiptSha256"
''' + installer
    if '\n' + DELIMITER + '\n' in '\n' + body + '\n':
        raise ValueError('Installer contains the document delimiter')
    # The agent may run this with /bin/sh: POSIX only. bash reads the installer from a private file with stdin closed,
    # so no child (docker compose exec -T forwards stdin) can swallow the rest of it and still end with status 0.
    # Its exit status is kept. Only then are the six timers and the pinned identity re-read, and only after both is
    # the verification marker printed: the adapter requires it as the line after the installer's exact footer.
    timers = ' '.join(TIMERS)
    command = '''set -eu
umask 077
: "${SSM_Tag:?SSM Agent ENV_VAR support required}"
: "${SSM_SourceSha:?}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat >"$work/install.sh" <<\'''' + DELIMITER + '''\'
''' + body + '''
''' + DELIMITER + '''
rc=0
bash "$work/install.sh" </dev/null >"$work/stdout" || rc=$?
cat "$work/stdout"
if [ "$rc" -ne 0 ]; then exit "$rc"; fi
installed=$(grep -c '^Installed TAG:' "$work/stdout" || true)
deployed=$(grep -c '^Deployed SHA:' "$work/stdout" || true)
if [ "$installed" != 1 ] || [ "$deployed" != 1 ] || \\
        [ "$(tail -n 2 "$work/stdout")" != "$(printf 'Installed TAG: %s\\nDeployed SHA: %s' "$SSM_Tag" "$SSM_SourceSha")" ]; then
    echo 'Installer ended without its exact footer; no verification marker' >&2
    exit 1
fi
for job in ''' + timers + '''; do
    enabled=$(systemctl is-enabled "ezil-os-staging-$job.timer" </dev/null 2>/dev/null || true)
    active=$(systemctl is-active "ezil-os-staging-$job.timer" </dev/null 2>/dev/null || true)
    if [ "$enabled" != enabled ] || [ "$active" != active ]; then
        echo "Staging timer is not enabled and active after install: $job" >&2
        exit 1
    fi
done
''' + IDENTITY_CHECK + '''printf 'OS_STAGING_VERIFIED instance=%s tag=%s source=%s timers=%s state=enabled+active\\n' \\
    ''' + INSTANCE_ID + ''' "$SSM_Tag" "$SSM_SourceSha" ''' + ','.join(TIMERS)
    return {
        'schemaVersion': '2.2',
        'description': 'Fixed OS staging verified installer; no caller shell, URL, bucket or target parameter.',
        'parameters': {name: {'type': 'String', 'allowedPattern': pattern, 'interpolationType': 'ENV_VAR'}
                       for name, pattern in {
                           'Tag': '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$',
                           'SourceSha': '^[0-9a-f]{40}$',
                           'ReceiptSha256': '^[0-9a-f]{64}$'}.items()},
        'mainSteps': [{'action': 'aws:runShellScript', 'name': 'verifiedStagingInstall',
                       'precondition': {'StringEquals': ['platformType', 'Linux']},
                       'inputs': {'timeoutSeconds': '900', 'runCommand': [command]}}],
    }


if __name__ == '__main__':
    print(json.dumps(definition(), indent=2))
