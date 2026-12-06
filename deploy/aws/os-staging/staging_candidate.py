#!/usr/bin/env python3
"""Validate a reviewed staging handoff and render commands; never execute them.

The checked-in contract deliberately has no approved release branch or delivery
role. This is not a substitute for GitHub check/identity/lease admission.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

from install_receipt import require
from source_provenance import commit, git, source

# The reviewed owner update candidate and the renderer declaration it introduced. An app that carries that renderer, or
# descends from that candidate, is an owner-permit product: the generic graph cannot install it or roll back from or to
# it. Only the paired app-swap controller can (pending ledger, one-shot, permit-first clear and verify before rollback).
OWNER_PERMIT_SOURCES = ('3f1d349e3445692e6815343e61dfe2fa7cd16a4f',)
OWNER_PERMIT_MARKER = b'STAGING_OWNER_UPDATE_PERMIT = "EZIL_AWS_OWNER_UPDATE_PERMIT"'
RENDERER = 'deploy/aws/os-staging/render-env.py'
PAIRED_ONLY = ('Owner update permit app needs the paired app-swap controller (pending ledger, one-shot, permit-first '
               'clear and verify before rollback); generic staging delivery refused')

PINNED = {
    'account': '452630323510', 'region': 'ap-south-1',
    'app_origin': 'https://os-staging.ezil.work',
    'instance_id': 'i-014810524754b9ed0', 'instance_name': 'ezil-os-billing-staging-host',
    'instance_environment': 'billing-staging', 'vpc_id': 'vpc-0f6bc19fdfd4209aa',
    'artifact_bucket': 'ezil-main-preview-artifacts-452630323510-aps1',
    'artifact_prefix': 'os-staging/images/', 'worker_name': 'ezil-os-worker-staging',
    'lease_role_arn': 'arn:aws:iam::452630323510:role/ezil-os-app-staging-lease',
}


def validate_identity(contract, request):
    require(contract.get('schema') == 1 and all(contract.get(k) == v for k, v in PINNED.items()),
            'Wrong staging target contract')
    require(contract.get('enabled') is True, 'Staging delivery is disabled pending activation approval')
    ref, role = contract.get('release_ref'), contract.get('delivery_role_arn')
    require(isinstance(ref, str) and re.fullmatch(r'refs/heads/[A-Za-z0-9][A-Za-z0-9_./-]*', ref),
            'No approved release branch')
    require(isinstance(role, str) and re.fullmatch(r'arn:aws:iam::452630323510:role/[A-Za-z0-9+=,.@_/-]+', role)
            and role != PINNED['lease_role_arn'], 'No approved AWS app delivery role; lease role is not a deployer')
    require(request.get('ref') == ref, 'Candidate is on an unapproved branch')
    require(all(request.get(k) == v for k, v in PINNED.items()), 'Candidate target differs from staging contract')
    for field in ('source', 'base', 'previous_app_source', 'worker_source'):
        require(re.fullmatch(r'[0-9a-f]{40}', request.get(field, '')), 'Missing exact source: ' + field)
    for field in ('previous_app_archive_sha256', 'previous_runtime_archive_sha256', 'worker_bundle_sha256'):
        require(re.fullmatch(r'[0-9a-f]{64}', request.get(field, '')), 'Missing immutable receipt: ' + field)
    for field in ('tag', 'previous_app_tag'):
        require(re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}', request.get(field, '')), 'Invalid tag')
    require(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', request.get('worker_version', '')),
            'Missing pinned Worker version')
    require(re.fullmatch(r'sha256:[0-9a-f]{64}', request.get('desktop_digest', '')), 'Desktop must use a digest')
    require(request.get('worker_action') == 'retain', 'Worker changes need their separate reviewed release')
    # Rollback is a manual install-verified of the previous app under its own, independently pinned source receipt;
    # the unverified legacy `install TAG` is no longer a handoff target.
    require(request.get('rollback_format') == 'install-verified' and request.get('rollback_reviewed') is True and
            re.fullmatch(r'[0-9a-f]{64}', request.get('previous_receipt_sha256', '')),
            'Rollback requires install-verified with the previous source receipt pinned')
    require(not {request['source'], request['previous_app_source']} & set(OWNER_PERMIT_SOURCES), PAIRED_ONLY)


def require_legacy_graph(root, request):
    """Local Git proof that neither the candidate nor its rollback target is an owner-permit app (call after validate_identity).

    Each full SHA must be a local commit whose render-env.py lacks the owner permit declaration and which does not descend
    from a reviewed owner-permit source. A shallow clone cannot prove ancestry and is refused.
    """
    require(git(root, 'rev-parse', '--is-shallow-repository').decode().strip() == 'false',
            'Shallow checkout cannot prove the rollback ancestry; fetch full history')
    known = [sha for sha in OWNER_PERMIT_SOURCES
             if subprocess.run(['git', '-C', str(root), 'cat-file', '-e', sha + '^{commit}'], capture_output=True).returncode == 0]
    for field in ('source', 'previous_app_source'):
        present = subprocess.run(['git', '-C', str(root), 'cat-file', '-e', request[field] + '^{commit}'], capture_output=True)
        require(re.fullmatch(r'[0-9a-f]{40}', request[field]) and present.returncode == 0, 'Local commit unavailable: ' + field)
        sha = commit(root, request[field])
        renderer = subprocess.run(['git', '-C', str(root), 'show', sha + ':' + RENDERER], capture_output=True)
        require(renderer.returncode == 0, 'Cannot read the app renderer of ' + field)
        require(OWNER_PERMIT_MARKER not in renderer.stdout, PAIRED_ONLY)
        for owner in known:
            # A full, non-shallow history without the reviewed source object holds none of its descendants.
            ancestry = subprocess.run(['git', '-C', str(root), 'merge-base', '--is-ancestor', owner, sha], capture_output=True)
            require(ancestry.returncode in (0, 1), 'Cannot prove the owner-permit ancestry of ' + field)
            require(ancestry.returncode == 1, PAIRED_ONLY)


def prepare(contract, request):
    validate_identity(contract, request)
    require(re.fullmatch(r'[0-9a-f]{64}', request.get('receipt_sha256', '')), 'Missing immutable receipt: receipt_sha256')
    role = contract['delivery_role_arn']
    return {'schema': 1, 'mode': 'review-only', 'deployment_authorized': False,
            'candidate': request, 'delivery_role_arn': role,
            'required_live_gates': ['exact GitHub checks and branch head', 'cb1 release ACK',
                                    'current host/VPC/identity and app/Worker/desktop readback',
                                    'shared staging lease', 'schema/backups and reviewed rollback'],
            'install_environment': {'OS_ENV': 'staging', 'OS_STAGING_INSTANCE_ID': PINNED['instance_id'],
                                    'OS_STAGING_ARTIFACT_BUCKET': PINNED['artifact_bucket']},
            'install_argv': ['bash', 'deploy/aws/os-staging/deploy.sh', 'install-verified',
                             request['tag'], request['source'], request['receipt_sha256']],
            'rollback_argv': ['bash', 'deploy/aws/os-staging/deploy.sh', 'install-verified', request['previous_app_tag'],
                              request['previous_app_source'], request['previous_receipt_sha256']],
            # Protected evidence for the release owner; nothing here runs a rollback.
            'rollback': {'mode': 'manual-install-verified', 'automatic': False,
                         'previous_app_tag': request['previous_app_tag'], 'previous_app_source': request['previous_app_source'],
                         'previous_receipt_sha256': request['previous_receipt_sha256'],
                         'previous_app_archive_sha256': request['previous_app_archive_sha256'],
                         'previous_runtime_archive_sha256': request['previous_runtime_archive_sha256']}}


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('request', type=Path)
    p.add_argument('--contract', type=Path, default=Path(__file__).with_name('pipeline.json'))
    args = p.parse_args()
    request = json.loads(args.request.read_text())
    result = prepare(json.loads(args.contract.read_text()), request)
    require(os.environ.get('GITHUB_SHA') == request['source'] and os.environ.get('GITHUB_REF') == request['ref'],
            'Handoff must run on the exact candidate SHA and approved ref')
    source(Path.cwd(), request['source'])
    commit(Path.cwd(), request['base'])
    git(Path.cwd(), 'merge-base', '--is-ancestor', request['base'], request['source'])
    require_legacy_graph(Path.cwd(), request)
    print(json.dumps(result, indent=2))
