"""Synthetic release registry at the live staging record widths, calibrated to the receipted live secret.

Receipt basis (1.0.66 cutover readback, secret version cbfa1e2d): 47 records, compact SecretString 64,247 bytes,
hashed SSM readback 1,218 bytes; the 47th record (1.0.66) is 1,232 compact bytes with two-digit workflow and
launch-template versions. Every value here is synthetic; only the field widths match the live records. The
non-registry part of the secret is one pad value sized so the 47-record fixture is exactly the receipted size.
"""
import json

from rebase import TOOL

LIVE_RECORDS, LIVE_SECRET_BYTES, LIVE_READBACK_BYTES, LIVE_RECORD_BYTES = 47, 64247, 1218, 1232
ARNS = ('stateMachineVersionArn', 'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn')
MACHINES = ('lifecycle', 'rebase-preparation', 'recovery')


def compact_bytes(value):
    return len(json.dumps(value, separators=(',', ':')).encode('utf-8'))


def record(n, previous_digest=None):
    """The n-th synthetic release (n < 80 keeps every version two digits wide, as live)."""
    lower = 'sha256:' + format(n + 1, '064x')
    previous = previous_digest or 'sha256:' + format(n + 4096, '064x')
    value = {'schemaVersion': 1, 'accountId': TOOL.ACCOUNT, 'region': TOOL.REGION, 'namespace': 'mum',
             'amiId': 'ami-' + format(n + 1, '017x'), 'recipeVersion': '1.0.' + str(20 + n),
             'lowerImageDigest': lower, 'lowerImageRef': TOOL.REPOSITORY + '@' + lower,
             'previousLowerImageDigest': previous, 'previousLowerImageRef': TOOL.REPOSITORY + '@' + previous,
             'agentCommit': format(n + 1, '040x')}
    for key, machine in zip(ARNS, MACHINES):
        value[key] = f'arn:aws:states:{TOOL.REGION}:{TOOL.ACCOUNT}:stateMachine:ezil-mum-{machine}:{10 + n}'
    value.update(launchTemplateId=TOOL.LAUNCH_TEMPLATE, launchTemplateVersion=str(10 + n),
                 createdAt='2026-11-%02dT%02d:00:00.000Z' % (1 + n // 24, n % 24))
    return value


def history(count):
    """count chained releases: each names its predecessor's lower, in createdAt order."""
    records = []
    for n in range(count):
        records.append(record(n, records[-1]['lowerImageDigest'] if records else None))
    return records


def deployment(records):
    """The regional deployment: live-width network fields, the newest record's tuple, and the registry."""
    tuple_ = {k: records[-1][k] for k in ('amiId', 'launchTemplateVersion', 'stateMachineVersionArn', 'lowerImageDigest',
                                          'previousLowerImageDigest', 'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn')}
    return {'accountId': TOOL.ACCOUNT, 'region': TOOL.REGION, 'namespace': 'mum', 'zoneId': 'aps1-az1',
            'subnetId': 'subnet-' + '1' * 17, 'securityGroupId': 'sg-' + '2' * 17, 'instanceTypes': ['m6i.large', 'm6i.xlarge', 'm6i.2xlarge'],
            'storage': {'rootDeviceName': '/dev/sda1', 'rootGiB': 30, 'dataMinGiB': 20, 'dataMaxGiB': 100},
            'dataKeyArn': f'arn:aws:kms:{TOOL.REGION}:{TOOL.ACCOUNT}:key/' + '3' * 8 + '-3333-3333-3333-' + '3' * 12,
            'launchTemplateId': TOOL.LAUNCH_TEMPLATE, **tuple_, 'releases': list(records)}


def secret(records):
    """Native-object app secret; the pad holds the 47-record fixture at exactly the receipted live size."""
    outer = {'EZIL_AWS_KILL_SWITCH': '1', 'PAD': '', TOOL.KEY: {TOOL.REGION: deployment(history(LIVE_RECORDS))}}
    outer['PAD'] = 'x' * (LIVE_SECRET_BYTES - compact_bytes(outer))
    outer[TOOL.KEY] = {TOOL.REGION: deployment(records)}
    return outer
