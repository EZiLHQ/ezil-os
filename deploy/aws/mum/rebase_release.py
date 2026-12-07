#!/usr/bin/env python3
"""Nonsecret plan and final evidence handling for the staged rebase release."""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
from pathlib import Path
import re
import subprocess
import sys

import rebase_manifest as manifest
import rebase_namespace as context
import rebase_schema
import rebase_ssm
import rebase_app
import rebase_cloudformation as cfn
import json

spec = importlib.util.spec_from_file_location('mum_json', Path(__file__).with_name('json-tool.py'))
json_tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(json_tool)
need = manifest.need
REPO = Path(__file__).resolve().parents[3]
BAKE_KEYS = ('schemaVersion', 'accountId', 'region', 'namespace', 'recipeVersion', 'lowerImageDigest',
             'lowerImageRef', 'previousLowerImageDigest', 'previousLowerImageRef', 'agentCommit')
PLAN_KEYS = ('schemaVersion', 'accountId', 'region', 'namespace', 'bake', 'buildArn', 'amiId',
             'configPath', 'configSha256', 'identityConfigPath', 'identityConfigSha256', 'schemaPath', 'schemaSha256', 'databaseSystemIdentifier', 'maintenance', 'rollout', 'evidence', 'ledgerGeneration')
VERSION_KEYS = ('stateMachineVersionArn', 'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn')
LEDGER_PATH = Path('/root/ezil-aws-mum/releases/promotion-ledger.json')
# Image-pinned app-only operations (rebase_app_swap.py). Older tooling refuses them as unknown.
APP_OPERATIONS = ('app-swap', 'app-restore')
# Fixed, nonsecret refusals the operator acts on; any other error prints only 'release refused'.
PUBLIC_REASONS = {'ledger drift', 'manual reconciliation required',
                  'identity stack drifted from the reviewed template',
                  'remote command not terminal; wait or cancel',
                  'secret written; app not yet adopted — resume the same operation',
                  'pending operation of another plan; run ledger-reconcile',
                  'pending operation differs; run ledger-reconcile',
                  'ledger-reconcile requires this plan pending entry',
                  'pending operation; run ledger-reconcile before planning',
                  'app operation pending; run app-swap-reconcile',
                  'one-shot SSM command already ended; reconcile it, never resubmit',
                  'one-shot SSM command failed; reconcile under the retained fence',
                  # App operations: the plan's stop conditions branch on these.
                  'live app differs from the plan before-state', 'staging host is not quiescent',
                  'candidate tag already names another image', 'post-install state differs; run app-swap-reconcile',
                  'staging host is not proven quiescent; retain the fence', 'app-swap-reconcile requires this plan pending entry',
                  'uncertain SSM submission; reconcile command before retry', 'archive receipt missing; run app-archive-check',
                  'stale plan: ledger generation advanced', 'app-restore must undo the latest completed app-swap',
                  'app secret changed while pending; manual reconciliation required',
                  'archive receipt does not match the inspected artifacts; run app-archive-check',
                  # Release registry encoding (registry_codec.py).
                  'target app renderer cannot expand the compact release registry',
                  'app SecretString exceeds Secrets Manager 65536-byte limit; legacy release registry encoding is full: run json-tool.py secret-registry-encoding compact first'}


def use_namespace(name):
    global LEDGER_PATH
    json_tool.use_namespace(name)
    cfn.use_namespace(name)
    rebase_ssm.use_namespace(name)
    LEDGER_PATH = Path(f'/root/ezil-aws-{name}/releases/promotion-ledger.json')


def scoped_manifest(path, **kwargs):
    value = manifest.load(context.path(path), repository=json_tool.REPOSITORY, **kwargs)
    context.scope(value)
    need(value['launchTemplateId'] == json_tool.LAUNCH_TEMPLATE, 'release launch-template identity mismatch')
    return value


def release_roles(directory, maintenance=False, legacy=False):
    source_name = 'maintenance-source-release.json' if maintenance else 'previous-rebase-release.json'
    source = manifest.load(Path(directory) / source_name, source=True, repository=json_tool.REPOSITORY)
    deployed = source if legacy else manifest.load(Path(directory) / 'deployed-release.json', source=True, repository=json_tool.REPOSITORY)
    for record in (deployed, source):
        context.scope(record)
        need(record['launchTemplateId'] == json_tool.LAUNCH_TEMPLATE, 'source launch-template identity mismatch')
    return deployed, source


def lineage(bake, source, maintenance):
    if maintenance:
        need(bake['previousLowerImageDigest'] is None and bake['previousLowerImageRef'] is None, 'maintenance previous must be null')
        need(source['lowerImageDigest'] == bake['lowerImageDigest'] and source['agentCommit'] != bake['agentCommit'], 'maintenance source lower/new agent mismatch')
    else:
        need((source['lowerImageDigest'], source['lowerImageRef']) == (bake['previousLowerImageDigest'], bake['previousLowerImageRef']), 'image predecessor and bake disagree')


def plan_roles(path, plan):
    return release_roles(Path(path).parent, plan['maintenance'], 'deployed-release.json' not in plan['evidence'])


def live_roles(path, plan, d, deployed=True):
    current, predecessor = plan_roles(path, plan)
    if deployed:
        manifest.promoted_release(d, current)
    if not plan['maintenance'] and 'ledgerGeneration' in plan:
        manifest.retained_release(d, predecessor)
    return current, predecessor


def ledger_tuple(d):
    return {k: d.get(k) for k in manifest.PROMOTION}


def load_ledger(ledger_path):
    return validate_ledger(manifest.read(safe_path(ledger_path)))


def validate_ledger(value):
    need(isinstance(value, dict) and set(value) == {'schemaVersion', 'entries'} and type(value['schemaVersion']) is int and value['schemaVersion'] == 1,
         'invalid promotion ledger')
    entries = value['entries']
    need(isinstance(entries, list) and bool(entries), 'empty promotion ledger; use ledger-init')
    for generation, entry in enumerate(entries, 1):
        base = {'generation', 'planSha256', 'operation'}
        state = entry.get('state', 'completed') if isinstance(entry, dict) else None
        fields = base | ({'state', 'before', 'expected'} if state == 'pending' else {'secretVersionId', 'tuple', 'appGitSha'})
        if state != 'pending' and isinstance(entry, dict) and 'registrySha256' in entry:
            fields.add('registrySha256')
        if isinstance(entry, dict) and 'state' in entry:
            fields.add('state')
        adopt = isinstance(entry, dict) and entry.get('operation') == 'app-adopt'
        if adopt:
            fields |= {'state', 'before', 'expected', 'registrySha256'}
        app_op = isinstance(entry, dict) and entry.get('operation') in APP_OPERATIONS
        if app_op:
            fields |= {'state'} | (set() if state == 'pending' else {'registrySha256', 'appImageId'})
        need(isinstance(entry, dict) and set(entry) == fields, 'invalid ledger entry')
        need(state in ('pending', 'completed', 'aborted'), 'invalid ledger state')
        need(type(entry['generation']) is int and entry['generation'] == generation, 'invalid ledger generation')
        snapshots = [entry['before'], entry['expected']] if state == 'pending' else [entry]
        if app_op and state == 'pending':
            need(isinstance(entry['before'], dict) and set(entry['before']) == {'secretVersionId', 'tuple', 'registrySha256', 'appGitSha', 'appImageId'} and
                 isinstance(entry['expected'], dict) and set(entry['expected']) == {'tuple', 'registrySha256', 'appGitSha', 'appImageId'}, 'invalid app operation snapshots')
        elif state == 'pending':
            need(isinstance(entry['before'], dict) and set(entry['before']) - {'registrySha256'} == {'secretVersionId', 'tuple', 'appGitSha'} and
                 isinstance(entry['expected'], dict) and set(entry['expected']) - {'registrySha256'} == {'tuple', 'appGitSha'}, 'invalid pending snapshots')
        if adopt:
            need(state == 'completed' and all(isinstance(entry[k], dict) and
                 set(entry[k]) == {'secretVersionId', 'tuple', 'registrySha256', 'appGitSha'} for k in ('before', 'expected')),
                 'invalid app-adopt snapshots')
            snapshots = [entry, entry['before'], entry['expected']]
        for snapshot in snapshots:
            need(json_tool.NAMESPACE != 'prd' or 'state' in entry and 'registrySha256' in snapshot,
                 'production ledger requires explicit state and registry pins')
            need('registrySha256' not in snapshot or manifest.matches(r'[0-9a-f]{64}', snapshot['registrySha256']), 'invalid ledger registry hash')
            need(manifest.matches(r'[0-9a-f]{40}', snapshot['appGitSha']) and
                 (entry['planSha256'] == 'app-adopt:' + entry['appGitSha'] if adopt else manifest.matches(r'[0-9a-f]{64}', entry['planSha256'])),
                 'invalid ledger source pin')
            need(not app_op or manifest.matches(r'sha256:[0-9a-f]{64}', snapshot['appImageId']), 'invalid ledger app image ID')
            need(entry['operation'] in ('source-init', 'apply-app', 'promote-canary', 'rollback', 'registry-gc', 'app-adopt', *APP_OPERATIONS) and
                 isinstance(snapshot.get('secretVersionId', 'expected'), str) and bool(snapshot.get('secretVersionId', 'expected')), 'invalid ledger operation/version')
            need(isinstance(snapshot['tuple'], dict) and set(snapshot['tuple']) == set(manifest.PROMOTION), 'invalid ledger tuple')
            scope = dict(accountId=json_tool.ACCOUNT, region=json_tool.REGION, namespace=json_tool.NAMESPACE, launchTemplateId=json_tool.LAUNCH_TEMPLATE)
            # A legacy ledger uses null placeholders for all four absent fields.
            # A target must have the complete, typed tuple, never partial nulls.
            pair = dict(snapshot['tuple'])
            if all(pair[k] is None for k in manifest.TUPLE):
                for key in manifest.TUPLE: pair.pop(key)
            json_tool.pair({'settings': {'deployment': {**scope, **pair}}})
            for key, suffix in zip(VERSION_KEYS, ('lifecycle', 'rebase-preparation', 'recovery')):
                if snapshot['tuple'][key] is not None: manifest.workflow(snapshot['tuple'][key], scope, suffix)
        if entry['operation'] == 'registry-gc':
            need('state' in entry and all('registrySha256' in snapshot for snapshot in snapshots),
                 'registry-gc requires explicit state and registry pins')
            if state == 'pending':
                need(entry['before']['tuple'] == entry['expected']['tuple'] and
                     entry['before']['appGitSha'] == entry['expected']['appGitSha'] and
                     entry['before']['registrySha256'] != entry['expected']['registrySha256'],
                     'registry-gc must change only registry identity')
        prior = entries[generation - 2] if generation > 1 else None
        if entry['operation'] == 'source-init':
            need(generation == 1 and state == 'completed' and 'state' in entry and
                 'registrySha256' in entry and all(entry['tuple'][k] is None for k in manifest.TUPLE),
                 'source-init is only a legacy registry baseline')
        if state == 'pending':
            need(prior is None or prior.get('state') != 'pending', 'unresolved pending ledger entry')
            need(prior is not None and prior.get('state', 'completed') in ('completed', 'aborted') and
                 state_matches(entry['before'], prior), 'app operation requires the completed registry baseline' if app_op else 'pending ledger before-state mismatch')
        if adopt:
            need(prior is not None and prior.get('state', 'completed') == 'completed' and 'registrySha256' in prior,
                 'app-adopt requires completed registry baseline')
            need(state_matches(entry['before'], prior) and
                 entry['expected'] == {k: entry[k] for k in entry['expected']} and
                 entry['before'] == {**entry['expected'], 'appGitSha': prior['appGitSha']} and
                 entry['appGitSha'] != prior['appGitSha'], 'app-adopt must change only app identity')
        elif prior and prior.get('state') == 'pending':
            need(state in ('completed', 'aborted') and entry['planSha256'] == prior['planSha256'] and entry['operation'] == prior['operation'], 'unresolved pending ledger entry')
            need(state_matches(entry, prior['expected' if state == 'completed' else 'before']), 'terminal state mismatch')
            if entry['operation'] == 'registry-gc':
                need(state_matches(entry, prior['expected' if state == 'completed' else 'before']),
                     'registry-gc terminal state mismatch')
        elif entry['operation'] == 'registry-gc':
            need(state == 'pending' and prior is not None, 'registry-gc requires pending predecessor')
        elif 'state' in entry:
            need(state == 'pending' and prior is not None or state == 'completed' and generation == 1, 'terminal ledger entry requires pending')
        if app_op and state == 'pending':
            before, expected = entry['before'], entry['expected']
            # An aborted entry records the unchanged before-state, so it is a valid baseline too.
            need(prior is not None and prior.get('state', 'completed') in ('completed', 'aborted') and 'registrySha256' in prior and
                 state_matches(before, prior) and (prior['operation'] not in APP_OPERATIONS or before['appImageId'] == prior['appImageId']),
                 'app operation requires the completed registry baseline')
            need(before['tuple'] == expected['tuple'] and before['registrySha256'] == expected['registrySha256'] and
                 before['appGitSha'] != expected['appGitSha'] and before['appImageId'] != expected['appImageId'],
                 'app operation must change only app identity')
            if entry['operation'] == 'app-restore':
                swap = entries[generation - 3] if generation > 2 else None
                need(prior['operation'] == 'app-swap' and swap is not None and swap.get('state') == 'pending' and
                     swap['planSha256'] == prior['planSha256'] and
                     (swap['before']['appGitSha'], swap['before']['appImageId']) == (expected['appGitSha'], expected['appImageId']),
                     'app-restore must undo the latest completed app-swap')
        elif app_op:
            need(prior is not None and prior.get('state') == 'pending', 'app operation terminal requires pending')
            side = prior['expected' if state == 'completed' else 'before']
            need(state_matches(entry, side) and entry['registrySha256'] == side['registrySha256'] and entry['appImageId'] == side['appImageId'],
                 'app operation terminal state mismatch')
    return value


def completed_entries(ledger):
    return [e for e in ledger['entries'] if e.get('state', 'completed') == 'completed']


def release_state(d, git_sha):
    registry = json.dumps(d.get('releases', []), sort_keys=True, separators=(',', ':'))
    return {'tuple': ledger_tuple(d), 'registrySha256': hashlib.sha256(registry.encode()).hexdigest(), 'appGitSha': git_sha}


def observed_state(envelope, d, git_sha):
    return {'secretVersionId': envelope['VersionId'], **release_state(d, git_sha)}


def state_matches(observed, expected):
    # VersionId is evidence, not release identity: admission gate updates share this secret.
    # Older entries have no registry hash; preserve their tuple/SHA-only comparison.
    return all(observed[k] == expected[k] for k in ('tuple', 'registrySha256', 'appGitSha')
               if k in expected and (k != 'appGitSha' or observed['appGitSha'] is not None))


def ledger_drift(ledger, envelope, d, git_sha=None):
    latest = ledger['entries'][-1]
    snapshots = [latest['before'], latest['expected']] if latest.get('state') == 'pending' else [completed_entries(ledger)[-1]]
    observed = observed_state(envelope, d, git_sha)
    need(any(state_matches(observed, s) for s in snapshots), 'ledger drift')


def ledger_admit(ledger_path, path, plan, envelope, d, operation):
    ledger = load_ledger(ledger_path)
    latest = ledger['entries'][-1]
    if latest.get('state') == 'pending':
        need(latest['planSha256'] == digest(path), 'pending operation of another plan; run ledger-reconcile')
        need(latest['operation'] == operation, 'pending operation differs; run ledger-reconcile')
    ledger_drift(ledger, envelope, d)
    completed = completed_entries(ledger)
    latest = completed[-1]
    own = [e for e in completed if e['planSha256'] == digest(path)]
    if own or 'ledgerGeneration' not in plan:
        need(latest['planSha256'] == digest(path), 'stale plan: latest ledger entry belongs to another plan')
    else:
        need(latest['generation'] == plan['ledgerGeneration'], 'stale plan: ledger generation advanced')
    if operation == 'rollback':
        need(any(e['operation'] == 'promote-canary' for e in own), 'rollback requires a ledger promotion')
        need(not any(e['operation'] == 'rollback' for e in own), 'release already rolled back')
    return ledger


def ledger_entry(path, operation, envelope, d, git_sha, generation):
    need(manifest.matches(r'[0-9a-f]{40}', git_sha), 'invalid running app gitSha')
    return {'generation': generation, 'planSha256': digest(path), 'operation': operation, 'state': 'completed',
            **observed_state(envelope, d, git_sha)}


def write_ledger_entry(ledger_path, ledger, path, plan, entry):
    need(load_plan(path) == plan, 'plan changed before ledger append')
    return write_ledger_append(ledger_path, ledger, entry)


def write_ledger_append(ledger_path, ledger, entry):
    need(load_ledger(ledger_path) == ledger, 'ledger changed during operation')
    # json_tool.write uses temp + fsync + rename + directory fsync. Caller holds app-secret.lock.
    updated = {**ledger, 'entries': [*ledger['entries'], entry]}
    validate_ledger(updated)
    # Preserve every historical entry's original bytes, including whitespace/key order.
    raw = safe_path(ledger_path).read_bytes().decode('utf-8')
    decoder = json.JSONDecoder()
    pos = raw.index('{') + 1
    while True:
        pos += len(raw[pos:]) - len(raw[pos:].lstrip())
        key, pos = decoder.raw_decode(raw, pos)
        pos = raw.index(':', pos) + 1
        pos += len(raw[pos:]) - len(raw[pos:].lstrip())
        _, end = decoder.raw_decode(raw, pos)
        if key == 'entries':
            serialized = raw[:end - 1] + ',' + json.dumps(entry, indent=2) + raw[end - 1:]
            break
        pos = raw.index(',', end) + 1
    json_tool.write(ledger_path, updated, serialized=serialized)
    return updated


def append_ledger(ledger_path, ledger, path, plan, operation, envelope, d, git_sha, state='completed'):
    entry = ledger_entry(path, operation, envelope, d, git_sha, ledger['entries'][-1]['generation'] + 1)
    entry['state'] = state
    return write_ledger_entry(ledger_path, ledger, path, plan, entry)


def live_app(path, plan, operation, envelope, fd, expected=None):
    result = app_operation(path, plan, operation, True, expected, install=False)
    check = json_tool.secret_aws(['get-secret-value', '--secret-id', json_tool.SECRET, '--output', 'json'], lock_fd=fd)
    need(check == envelope and load_plan(path) == plan, 'ledger inputs changed during readback')
    need(result is not None and manifest.matches(r'[0-9a-f]{40}', result.get('gitSha')), 'ledger app readback missing')
    return result


def begin_operation(ledger_path, ledger, path, plan, operation, envelope, d, expected_d, apply, fd):
    latest = ledger['entries'][-1]
    result = live_app(path, plan, ('registry-gc-check-g' if operation == 'registry-gc' else 'ledger-check-g') + str(latest['generation']), envelope, fd,
                      rebase_app.public_deployment(d) if operation == 'registry-gc' else None)
    if operation == 'registry-gc':
        need(plan['rollout']['app']['tag'] == '478c66b3559c' and
             result['gitSha'] == plan['rollout']['app']['gitSha'], 'registry-gc requires the same frozen app')
    ledger_drift(ledger, envelope, d, result['gitSha'])
    expected = release_state(expected_d, plan['rollout']['app']['gitSha'])
    if latest.get('state') == 'pending':
        need(state_matches(expected, latest['expected']), 'pending operation expected state changed')
        return ledger, latest['generation']
    generation = latest['generation'] + 1
    entry = {'generation': generation, 'planSha256': digest(path), 'operation': operation, 'state': 'pending',
             'before': observed_state(envelope, d, result['gitSha']), 'expected': expected}
    if apply:
        ledger = write_ledger_entry(ledger_path, ledger, path, plan, entry)
    return ledger, generation


def safe_path(path):
    path = context.path(path)
    need(path.is_absolute() and path.is_file() and not path.is_symlink(), 'regular absolute artifact path required')
    return path


def digest(path):
    return hashlib.sha256(safe_path(path).read_bytes()).hexdigest()


def staging(config):
    d = config['settings']['deployment']
    need((d['accountId'], d['region'], d['namespace']) == (json_tool.ACCOUNT, json_tool.REGION, json_tool.NAMESPACE), 'staging deployment identity mismatch')
    need(config['settings'].get('authorityOrigin') == json_tool.ORIGIN, 'namespace authority origin mismatch')
    json_tool.pair(config)
    need(d.get('launchTemplateId') == json_tool.LAUNCH_TEMPLATE, 'configured launch-template identity mismatch')
    if json_tool.NAMESPACE == 'prd':
        need(config.get('appCaller') == json_tool.PROFILE['appCaller'], 'production app caller mismatch')
        need(config.get('deploy', {}).get('assetBucketName') == json_tool.BUCKET, 'production lifecycle bucket mismatch')
    return d


def bake_evidence(directory):
    bake = manifest.read(directory / 'bake-inputs.json', 16384)
    need(isinstance(bake, dict) and set(bake) == set(BAKE_KEYS), 'bake evidence fields mismatch')
    context.scope(bake)
    image = manifest.read(directory / 'image.json')
    need(len(image['Images']) == 1, 'one baked AMI required')
    ami = image['Images'][0]['ImageId']
    json_tool.main(['image', str(directory / 'image.json'), ami])
    build_arn = safe_path(directory / 'build-arn.txt').read_text().strip()
    need(manifest.matches(rf'arn:aws:imagebuilder:ap-south-1:452630323510:image/ezil-host-{json_tool.NAMESPACE}/[0-9]+\.[0-9]+\.[0-9]+/[1-9][0-9]*', build_arn), 'build ARN mismatch')
    return bake, ami, build_arn


def make_plan(directory, config_path, identity_path, system_id=None, rollout_path=None, ledger_path=None):
    directory = context.path(directory).resolve()
    config_path, identity_path = safe_path(config_path), safe_path(identity_path)
    config = manifest.read(config_path)
    deployment = staging(config)
    identity = manifest.read(identity_path)
    if json_tool.NAMESPACE == 'prd':
        json_tool.namespace_config('identity', identity_path)
        need(identity.get('imageJobDeployment') == deployment, 'identity boundary and deployment tuple disagree')
    need((identity['accountId'], identity['region'], identity['namespace']) == (json_tool.ACCOUNT, json_tool.REGION, json_tool.NAMESPACE), 'staging identity config mismatch')
    context.system_id(system_id)
    bake, ami, build_arn = bake_evidence(directory)
    maintenance = (directory / 'maintenance-source-release.json').is_file()
    # Draft references can be desired versions, but no manifest is made until published readbacks.
    candidate = {**bake, **{k: deployment[k] for k in (*VERSION_KEYS, 'launchTemplateId', 'launchTemplateVersion')},
                 'amiId': ami, 'createdAt': datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')}
    manifest.validate(candidate, target=not maintenance, repository=json_tool.REPOSITORY)
    need(all(deployment[k] == candidate[k] for k in (*manifest.PROMOTION, 'launchTemplateId')), 'desired deployment and bake disagree')
    schema = (REPO / 'docs/aws-computers/sql/0002_image_rebase.sql.txt').resolve()
    source_name = 'maintenance-source-release.json' if maintenance else 'previous-rebase-release.json'
    evidence = {name: digest(directory / name) for name in ('bake-inputs.json', 'build-arn.txt', 'build.json', 'image.json', source_name, 'deployed-release.json')}
    deployed, source = release_roles(directory, maintenance)
    lineage(bake, source, maintenance)
    rollout = pin_rollout(rollout_path, bake) if rollout_path else None
    if json_tool.NAMESPACE == 'prd': need(rollout is not None, 'production requires reviewed rollout and app artifact')
    with json_tool.app_secret_lock() as fd:
        envelope = json_tool.secret_aws(['get-secret-value', '--secret-id', json_tool.SECRET, '--output', 'json'], lock_fd=fd)
        _, d = secret_deployment(envelope)
        manifest.promoted_release(d, deployed)
        if not maintenance:
            manifest.retained_release(d, source)
        ledger = load_ledger(ledger_path or LEDGER_PATH)
        need(ledger['entries'][-1].get('state') != 'pending', 'pending operation; run ledger-reconcile before planning')
        ledger_drift(ledger, envelope, d)
        if json_tool.NAMESPACE == 'prd':
            latest = completed_entries(ledger)[-1]
            if latest['operation'] == 'source-init':
                need(envelope['VersionId'] == latest['secretVersionId'], 'source admission secret version drift')
            running = app_operation(directory / 'rebase-plan.json', {'rollout': rollout}, 'plan-gate', True,
                                    rebase_app.public_deployment(d), install=False)
            ledger_drift(ledger, envelope, d, running['gitSha'])
            need(json_tool.secret_aws(['get-secret-value', '--secret-id', json_tool.SECRET, '--output', 'json'], lock_fd=fd) == envelope,
                 'secret changed during plan admission')
    plan = dict(zip(PLAN_KEYS, (1, json_tool.ACCOUNT, json_tool.REGION, json_tool.NAMESPACE, bake, build_arn, ami,
        str(config_path), digest(config_path), str(identity_path), digest(identity_path), str(schema), digest(schema), system_id, maintenance, rollout, evidence, completed_entries(ledger)[-1]['generation'])))
    path = directory / 'rebase-plan.json'
    if path.exists():
        need(manifest.read(path) == plan, 'existing plan differs; retain the release and use a new directory')
    else:
        json_tool.write(path, plan)
    print(f'Reviewed plan: {path}')


def load_plan(path):
    path = safe_path(path)
    plan = manifest.read(path, 65536)
    need(isinstance(plan, dict) and set(plan) in (set(PLAN_KEYS), set(PLAN_KEYS) - {'ledgerGeneration'}) and type(plan['schemaVersion']) is int and plan['schemaVersion'] == 1, 'invalid plan schema')
    need(json_tool.NAMESPACE == 'mum' or 'ledgerGeneration' in plan, 'production requires a ledger-bound plan')
    if 'ledgerGeneration' in plan:
        need(type(plan['ledgerGeneration']) is int and plan['ledgerGeneration'] >= 1, 'invalid ledger generation pin')
    need((plan['accountId'], plan['region'], plan['namespace']) == (json_tool.ACCOUNT, json_tool.REGION, json_tool.NAMESPACE), 'staging plan identity mismatch')
    need(plan['schemaPath'] == str((REPO / 'docs/aws-computers/sql/0002_image_rebase.sql.txt').resolve()), 'unreviewed schema path')
    for field in ('config', 'identityConfig', 'schema'):
        need(digest(plan[field + 'Path']) == plan[field + 'Sha256'], 'reviewed input changed: ' + field)
    need(type(plan['maintenance']) is bool and (plan['databaseSystemIdentifier'] is None or manifest.matches(r'[0-9]{1,20}', plan['databaseSystemIdentifier'])), 'invalid release mode or database identity')
    context.system_id(plan['databaseSystemIdentifier'])
    source_name = 'maintenance-source-release.json' if plan['maintenance'] else 'previous-rebase-release.json'
    names = {'bake-inputs.json', 'build-arn.txt', 'build.json', 'image.json', source_name}
    if 'ledgerGeneration' in plan or 'deployed-release.json' in plan['evidence']:
        names.add('deployed-release.json')
    need(set(plan['evidence']) == names, 'plan evidence fields mismatch')
    for name, expected in plan['evidence'].items():
        need(digest(path.parent / name) == expected, 'bake evidence changed')
    bake, ami, build_arn = bake_evidence(path.parent)
    need(plan['bake'] == bake and plan['amiId'] == ami and plan['buildArn'] == build_arn, 'plan bake mismatch')
    _, source = plan_roles(path, plan)
    lineage(bake, source, plan['maintenance'])
    deployment = staging(manifest.read(plan['configPath']))
    if json_tool.NAMESPACE == 'prd':
        json_tool.namespace_config('identity', plan['identityConfigPath'])
        need(manifest.read(plan['identityConfigPath']).get('imageJobDeployment') == deployment, 'identity boundary and deployment tuple disagree')
    if plan['rollout'] is not None:
        verify_rollout(plan['rollout'])
    return plan


def aws(*args):
    # Only reviewed nonsecret readbacks. No SDK/default provider or credential file reads here.
    result = subprocess.run(['aws', '--profile', 'ezil-admin', '--region', json_tool.REGION, '--no-cli-pager', *args, '--output', 'json'],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90, check=False)
    need(result.returncode == 0, 'AWS readback failed (provider details suppressed)')
    need(len(result.stdout) <= 4 * 1024 * 1024, 'AWS readback too large')
    return manifest.loads(result.stdout.decode('utf-8')) if result.stdout.strip() else {}


def readbacks(plan):
    deployment = staging(manifest.read(plan['configPath']))
    return {
        'build': aws('imagebuilder', 'get-image', '--image-build-version-arn', plan['buildArn']),
        'image': aws('ec2', 'describe-images', '--image-ids', plan['amiId'], '--owners', json_tool.ACCOUNT),
        'template': aws('ec2', 'describe-launch-template-versions', '--launch-template-id', deployment['launchTemplateId'], '--versions', deployment['launchTemplateVersion']),
        'versions': {key: aws('stepfunctions', 'list-state-machine-versions', '--state-machine-arn', deployment[key].rsplit(':', 1)[0]) for key in VERSION_KEYS},
        'workflows': {key: aws('stepfunctions', 'describe-state-machine', '--state-machine-arn', deployment[key]) for key in VERSION_KEYS},
    }


def validate_build(value, build_arn, build, source=False):
    need(build['arn'] == build_arn and build['state']['status'] == 'AVAILABLE', 'bake not available')
    amis = build['outputResources']['amis']
    need(len(amis) == 1 and amis[0]['image'] == value['amiId'] and amis[0]['region'] == value['region'] and amis[0].get('accountId', value['accountId']) == value['accountId'], 'build output identity mismatch')
    recipe = build['imageRecipe']
    need(recipe['version'] == value['recipeVersion'] and recipe['name'] == f'ezil-host-{json_tool.NAMESPACE}', 'bake recipe mismatch')
    need(len(recipe['components']) == 1, 'unexpected bake components')
    bindings = recipe['components'][0]['parameters']
    params = {v['name']: v['value'] for v in bindings}
    need(len(params) == len(bindings), 'duplicate component binding')
    for key, expected in {'DesktopImageRef': value['lowerImageRef'], 'DesktopImageId': value['lowerImageDigest'],
                          'PreviousDesktopImageRef': value['previousLowerImageRef'], 'PreviousDesktopImageId': value['previousLowerImageDigest'],
                          'AgentSrcS3Uri': f"s3://{json_tool.BUCKET}/ami/host-agent-{value['agentCommit']}.tgz"}.items():
        actual = params.get(key, [''] if source and expected is None and key.startswith('Previous') else None)
        need(actual == [expected if expected is not None else ''], 'bake binding mismatch: ' + key)
    if json_tool.NAMESPACE == 'prd':
        need(params.get('EnrollUrl') == [json_tool.ORIGIN + '/api/compute/aws/enroll'], 'bake enroll origin mismatch')


def final_manifest(plan, evidence, now=None):
    deployment = staging(manifest.read(plan['configPath']))
    value = manifest.validate({**plan['bake'], 'amiId': plan['amiId'],
        **{k: deployment[k] for k in (*VERSION_KEYS, 'launchTemplateId', 'launchTemplateVersion')},
        'createdAt': now or datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')}, target=not plan.get('maintenance', False), repository=json_tool.REPOSITORY)
    need(all(deployment[k] == value[k] for k in (*manifest.PROMOTION, 'launchTemplateId')), 'manifest/deployment mismatch')
    validate_build(value, plan['buildArn'], evidence['build']['image'])
    images = evidence['image']['Images']
    need(not evidence['image'].get('NextToken') and len(images) == 1, 'AMI readback incomplete')
    image = images[0]
    need(all(image.get(k) == v for k, v in {'ImageId': value['amiId'], 'OwnerId': value['accountId'], 'State': 'available', 'Architecture': 'x86_64', 'Public': False}.items()), 'AMI readback mismatch')
    templates = evidence['template']['LaunchTemplateVersions']
    need(not evidence['template'].get('NextToken') and len(templates) == 1, 'launch-template readback incomplete')
    template = templates[0]
    need(template['LaunchTemplateId'] == value['launchTemplateId'] and type(template['VersionNumber']) is int and str(template['VersionNumber']) == value['launchTemplateVersion'] and template['LaunchTemplateData']['ImageId'] == value['amiId'], 'launch-template tuple mismatch')
    for key in VERSION_KEYS:
        versions = evidence['versions'][key]
        need(not versions.get('nextToken'), 'workflow version readback incomplete')
        need(value[key] in [v['stateMachineVersionArn'] for v in versions['stateMachineVersions']], 'workflow version is not published')
        workflow = evidence['workflows'][key]
        need(workflow['stateMachineArn'] in (value[key], value[key].rsplit(':', 1)[0]) and workflow['type'] == 'STANDARD' and workflow['status'] == 'ACTIVE', 'workflow readback mismatch')
    return value


def finalize(path, apply):
    plan = load_plan(path)
    for phase in ('apply-schema', 'apply-identity', 'apply-workflows'):
        require_receipt(path, phase)
    evidence = readbacks(plan)
    target = Path(path).parent / 'rebase-release.json'
    existing = manifest.load(target, target=not plan['maintenance'], repository=json_tool.REPOSITORY) if target.exists() else None
    value = final_manifest(plan, evidence, existing['createdAt'] if existing else None)
    need(existing is None or existing == value, 'final manifest is immutable; use another release directory')
    # Recheck pinned inputs after potentially slow readbacks.
    need(load_plan(path) == plan, 'plan changed during finalization')
    if apply:
        json_tool.write(Path(path).parent / 'rebase-readbacks.json', evidence)
        if existing is None:
            json_tool.write(target, value)
        print(f'Final manifest verified: {target}')
    else:
        print('DRY RUN: final evidence verified; add --apply to write rebase-release.json')



def apply_schema(path, apply):
    plan = load_plan(path)
    system_id = plan['databaseSystemIdentifier']
    need(system_id is not None, 'plan requires --expect-system-id independently observed on the preview DB host')
    sql = safe_path(plan['schemaPath']).read_bytes()
    body = rebase_schema.body(sql, system_id)
    receipt = rebase_ssm.run(Path(path).parent, 'apply-schema', body, apply, aws, json_tool.write)
    need(load_plan(path) == plan, 'plan changed during schema application')
    if receipt is not None:
        rebase_schema.validate_receipt(receipt, sql, system_id)
        json_tool.write(Path(path).parent / 'apply-schema-receipt.json', {'planSha256': digest(path), 'evidence': receipt})
        print('Staging schema verified; receipt retained')



def pin_rollout(path, bake):
    value=manifest.read(safe_path(path))
    need(set(value) in ({'schemaVersion','stacks','app'},{'schemaVersion','stacks','app','poolIam'}) and type(value['schemaVersion']) is int and value['schemaVersion']==1,'invalid rollout review')
    need(set(value['stacks'])==set(cfn.STACKS),'all three stack reviews required')
    if 'poolIam' in value:
        value['poolIam']=str(safe_path(value['poolIam']))
        value['poolIamSha256']=digest(value['poolIam'])
    pool_iam=cfn.load_pool_iam(value,digest)
    for phase,spec in value['stacks'].items():
        fields={'stackName','changeSetArn','roleArn','beforeTemplatePath','candidateTemplatePath','reviewPath'}
        need(set(spec) in (fields,fields | {'beforeParameters'}),'invalid stack review fields')
        need(spec['stackName']==cfn.STACKS[phase] and (phase=='identity' and spec['changeSetArn'] is None or manifest.matches(r'arn:aws:cloudformation:ap-south-1:452630323510:changeSet/[A-Za-z0-9-]+/[a-zA-Z0-9-]+',spec['changeSetArn'])),'invalid staged change set identity')
        for name in ('beforeTemplate','candidateTemplate','review'):
            spec[name+'Path']=str(safe_path(spec[name+'Path']))
            spec[name+'Sha256']=digest(spec[name+'Path'])
        need(spec['roleArn'] == (None if phase == 'identity' else cfn.ROLE), 'rollout execution role mismatch')
        validate_stack_review(phase,spec,pool_iam)
    app=value['app']
    need(set(app)=={'tag','gitSha','checksumSha256'},'invalid app review fields')
    need(app['gitSha']==bake['agentCommit'],'app and host must use the same reviewed integrated source commit')
    installer=REPO/'deploy/aws/os-staging/install-host.sh'
    rebase_app.body(safe_path(installer).read_text(),app,install=False)
    value['installerSha256']=digest(installer)
    return value


def validate_stack_review(phase,spec,pool_iam=None):
    if 'beforeParameters' in spec:
        need(phase=='identity' and spec['changeSetArn'] is None,'beforeParameters requires unchanged identity')
        cfn.parameters(spec['beforeParameters'])
    cfn.validate_templates(phase,manifest.read(spec['beforeTemplatePath']),manifest.read(spec['candidateTemplatePath']),
                           manifest.read(spec['reviewPath']),unchanged=spec['changeSetArn'] is None,pool_iam=pool_iam)


def verify_rollout(value):
    pool_iam=cfn.load_pool_iam(value,digest)
    for phase,spec in value['stacks'].items():
        for name in ('beforeTemplate','candidateTemplate','review'):
            need(digest(spec[name+'Path'])==spec[name+'Sha256'],'rollout artifact changed')
        need(spec['stackName'] == cfn.STACKS[phase], 'rollout stack namespace mismatch')
        need(spec['roleArn'] == (None if phase == 'identity' else cfn.ROLE), 'rollout execution role mismatch')
        validate_stack_review(phase,spec,pool_iam)
    need(digest(REPO/'deploy/aws/os-staging/install-host.sh')==value['installerSha256'],'staging installer changed')


def write_receipt(path,phase,evidence):
    json_tool.write(Path(path).parent/(phase+'-receipt.json'),{'planSha256':digest(path),'evidence':evidence})


def require_receipt(path,phase):
    receipt=manifest.read(safe_path(Path(path).parent/(phase+'-receipt.json')))
    need(set(receipt)=={'planSha256','evidence'} and receipt['planSha256']==digest(path),'phase receipt does not match plan: '+phase)
    evidence=receipt['evidence'];plan=load_plan(path)
    if phase=='apply-schema':
        rebase_schema.validate_receipt(evidence,safe_path(plan['schemaPath']).read_bytes(),plan['databaseSystemIdentifier'])
    elif phase in ('apply-identity','apply-workflows'):
        need(plan['rollout'] is not None,'cloud receipt requires pinned rollout')
        names=('identity',) if phase=='apply-identity' else ('foundation','workflows')
        need(set(evidence)==set(names) | ({'readbacks'} if phase=='apply-workflows' else set()),'invalid cloud receipt fields')
        for name in names:
            expected=plan['rollout']['stacks'][name]
            if name=='identity' and expected['changeSetArn'] is None:
                recorded=evidence[name].get('parameters')
                params=cfn.parameters(expected.get('beforeParameters',recorded))
                need(evidence[name]=={'changeSetArn':None,'candidateSha256':expected['candidateTemplateSha256'],'status':'unchanged',
                     'liveTemplateSha256':cfn.template_sha256(manifest.read(expected['candidateTemplatePath'])),'parameters':params},
                     'invalid unchanged identity evidence')
            else:
                need(evidence[name]=={'changeSetArn':expected['changeSetArn'],'candidateSha256':expected['candidateTemplateSha256'],'status':'complete'},'invalid cloud completion evidence')
        if phase=='apply-workflows':final_manifest(plan,evidence['readbacks'])
    elif phase=='apply-app':
        need(evidence['gitSha']==plan['rollout']['app']['gitSha'] and evidence['killSwitch']=='1','invalid app compatibility receipt')
    return evidence


def secret_deployment(envelope):
    """(outer, d): the secret exactly as stored, and a private copy of the regional deployment whose registry is
    the decoded legacy list (release-registry/compact-1 at rest is canonical or refused). Every count, ledger
    state, public deployment, role and static check reads d; only edit_release_secret re-encodes on write."""
    outer=manifest.loads(envelope['SecretString'])
    rebase_app.gate(outer)
    ds,_=json_tool.secret_deployments(outer)
    d=ds[json_tool.REGION]
    need((d['accountId'],d['region'],d['namespace'],d['launchTemplateId'])==(json_tool.ACCOUNT,json_tool.REGION,json_tool.NAMESPACE,json_tool.LAUNCH_TEMPLATE),'secret deployment identity mismatch')
    manifest.deployment_tuple(d)
    json_tool.pair({'settings': {'deployment': d}})
    return outer,d



def static_deployment(plan,d):
    desired=staging(manifest.read(plan['configPath']))
    keys=(rebase_app.public_deployment(d).keys() | rebase_app.public_deployment(desired).keys()) - set(manifest.PROMOTION) - {'releases'}
    need(all(d.get(k)==desired.get(k) for k in keys),'deployment network/storage/identity changed outside the promotion tuple')

# apply_app runs the plan's new app against hosts still on the deployed AMI's agent. The baked agent is
# `git archive <agentCommit>:infra/host-agent`, so tree identity is exact. Reviewed exceptions
# below bind complete old/new file modes and blobs; no path-only or feature-flag exception exists.
HOST_AGENT='infra/host-agent'
HOST_AGENT_EXCEPTION={
    'lib/ezil_host/attest.py':(None,'100644 a86a795c144f399567a0ae2a9d5c20c42d89e738'),
    'lib/ezil_host/cli.py':('100644 be52080df39b5fc598f88dd6db053a091a8b0d2b','100644 23d82c44207b9741f346edcca06cf2928aed94fa'),
    'test/test_attest.py':(None,'100644 372195faa9675b751ae7b52381dccf32225a17ca'),
}


# 5127d85f -> 68dfb30a host tree: the same reviewed attestation lane plus the closed
# standalone Git protocol/runtime update. Older app requests remain accepted; new optional
# metadata stays gated until the matching Worker and host are qualified. A later byte or
# mode change requires another review, even in one of these files.
HOST_AGENT_STANDALONE_EXCEPTION={
    'lib/ezil_host/attest.py':(None,'100644 a86a795c144f399567a0ae2a9d5c20c42d89e738'),
    'lib/ezil_host/cli.py':('100644 be52080df39b5fc598f88dd6db053a091a8b0d2b','100644 23d82c44207b9741f346edcca06cf2928aed94fa'),
    'lib/ezil_host/standalone_git.py':('100644 037ceac62f11f3e8e712fff9b49aceacc18dc99a','100644 58ec9ab326c7b3734f4834402d2f766b3de863e7'),
    'lib/ezil_host/standalone_git_assets/pin.json':('100644 957e402c703ff6d642d1f9164a5ce80e1c92aca3','100644 c167f33cf3cd6766898375ea6bdece74ddce7d55'),
    'lib/ezil_host/standalone_git_assets/supervise.py':('100644 60ca19fea4c83848f376e63817fc3bf927be66de','100644 e578c8cd0df336409b609d6c4bf9df120ba913a1'),
    'lib/ezil_host/standalone_git_runtime.py':('100644 55ca45da446bcee299579a22b858d46016fb56ee','100644 8591353fbdedb0569c844333af57c5f1a49c10ce'),
    'test/test_attest.py':(None,'100644 372195faa9675b751ae7b52381dccf32225a17ca'),
    'test/test_standalone_git.py':('100644 248e8e11e620c2b5150b5ee443cb590c8cc64d8c','100644 9a5ec1c5fbe57d72c0dbd0c3fb5fcd12b300e0bf'),
}


# Directed transitions to the reviewed host tree 96ff8e22 (standalone Git edge/history/resilience update) and
# to b7700d49 (96ff8e22 plus closed repository failure diagnostics; host_ready keeps the full committed-marker
# binding, and supervisor_unavailable keeps the uncertain-writer fence). Each binds the EXACT deployed host tree, the EXACT baked host tree AND the complete mode/blob delta. Unlike the
# delta-only exceptions above, any other file difference, including an unchanged extra file present on BOTH sides,
# changes a tree id and is refused, and so is the reverse direction. Only these directions exist.
HOST_AGENT_DIRECTED_EXCEPTIONS=(
    # 1f4712c4 and 6a187841 (one host tree c87c304c) -> 96ff8e22: eight paths.
    ('c87c304c42e1ce02164f5e3ea8d0e6f0eee24a9d','96ff8e224443e0d684cb99e808a903235f2def11',{
        'README.md':('100644 911d6295f1cc8f68c7a388d6ea9002b7bb1b1a72','100644 ca1728be8a6bfb6dea9ae6846e6c47e568c5853e'),
        'lib/ezil_host/agent.py':('100644 e87ac93fcb723021b758501d7359718c23f37ad4','100644 7d3e661a7cc6169df602bb2fe0085eec75f51abf'),
        'lib/ezil_host/standalone_git.py':('100644 58ec9ab326c7b3734f4834402d2f766b3de863e7','100644 826a4c84c838f60b0cae9d4ef63426326b286421'),
        'test/mutate.sh':('100755 6fc169ce8ab5015e2aaeafcc900d42d9ed7256dc','100755 dc163e4266cea435bff31c3f0cd3a03ffe4cc160'),
        'test/test-units.sh':('100755 1ad3690a44c6a1fdd75f15933a49605e0c2d203b','100755 adedb61b4475977cb44fff69eb58add1c1faefa1'),
        'test/test_history_stop.py':('100644 a7156588d88c2e10ce4ece5f02b78a4749111c33','100644 35adb455568ad48870c38e5e1f21b39fbc9ab9f0'),
        'test/test_host_resilience.py':('100644 f30ffd16c5c15377068638388924725dfc1b69c0','100644 16c9c704597b3fd45b19f92827606c33d5986042'),
        'test/test_standalone_git_edge.py':('100644 e25c9fa487d186cceaffb3d944d9dce3d20ef4a3','100644 68a62f9f6b1f3f0e9f73fde5be13514fb7dba196'),
    }),
    # main 9ca8b3c0 host tree 7a35e4c5 -> 96ff8e22: nine paths (a source comparison; not a claim about the deployed agent).
    ('7a35e4c5ec543abe83b9bccc8c6e5af815e02247','96ff8e224443e0d684cb99e808a903235f2def11',{
        'lib/ezil_host/agent.py':('100644 808dcd7993cd026bee8fc5c24078752ca2a00a69','100644 7d3e661a7cc6169df602bb2fe0085eec75f51abf'),
        'lib/ezil_host/edge.py':('100644 ad563b171cefcce08fa86ec11ea8916a35c0ee34','100644 745147e6964ede7373367b6d25565d3aa758f335'),
        'lib/ezil_host/standalone_git.py':(None,'100644 826a4c84c838f60b0cae9d4ef63426326b286421'),
        'lib/ezil_host/standalone_git_assets/pin.json':(None,'100644 c167f33cf3cd6766898375ea6bdece74ddce7d55'),
        'lib/ezil_host/standalone_git_assets/stage.py':(None,'100644 8efaa0cab42cfb4fce9310bb137146465cc523da'),
        'lib/ezil_host/standalone_git_assets/supervise.py':(None,'100644 e578c8cd0df336409b609d6c4bf9df120ba913a1'),
        'lib/ezil_host/standalone_git_runtime.py':(None,'100644 8591353fbdedb0569c844333af57c5f1a49c10ce'),
        'test/test_standalone_git.py':(None,'100644 9a5ec1c5fbe57d72c0dbd0c3fb5fcd12b300e0bf'),
        'test/test_standalone_git_edge.py':(None,'100644 68a62f9f6b1f3f0e9f73fde5be13514fb7dba196'),
    }),
    # S 0c113cb4 host tree 96ff8e22 -> b7700d49: the closed repository failure diagnostics, 5 paths.
    ('96ff8e224443e0d684cb99e808a903235f2def11','b7700d49c946157cd75c862bce867caf7fd08810',{
        'lib/ezil_host/edge.py':('100644 745147e6964ede7373367b6d25565d3aa758f335','100644 e621a7861f4f2dbaba2fe303e7222903b0173e5d'),
        'lib/ezil_host/standalone_git.py':('100644 826a4c84c838f60b0cae9d4ef63426326b286421','100644 b54d07996810668b54e6aa007edbf00a89daad38'),
        'lib/ezil_host/standalone_git_runtime.py':('100644 8591353fbdedb0569c844333af57c5f1a49c10ce','100644 2996b5a7703b03bb4d73708ca169e422cf990965'),
        'test/test_standalone_git.py':('100644 9a5ec1c5fbe57d72c0dbd0c3fb5fcd12b300e0bf','100644 a406d07d8c9ddc30800bc7f001be1929bdc91beb'),
        'test/test_standalone_git_edge.py':('100644 68a62f9f6b1f3f0e9f73fde5be13514fb7dba196','100644 1237865c01c065e419015c1813bd09ffec8751b0'),
    }),
    # 1f4712c4 and 6a187841 (host tree c87c304c) -> b7700d49: the reviewed 96ff8e22 update plus the diagnostics, 11 paths.
    ('c87c304c42e1ce02164f5e3ea8d0e6f0eee24a9d','b7700d49c946157cd75c862bce867caf7fd08810',{
        'README.md':('100644 911d6295f1cc8f68c7a388d6ea9002b7bb1b1a72','100644 ca1728be8a6bfb6dea9ae6846e6c47e568c5853e'),
        'lib/ezil_host/agent.py':('100644 e87ac93fcb723021b758501d7359718c23f37ad4','100644 7d3e661a7cc6169df602bb2fe0085eec75f51abf'),
        'lib/ezil_host/edge.py':('100644 745147e6964ede7373367b6d25565d3aa758f335','100644 e621a7861f4f2dbaba2fe303e7222903b0173e5d'),
        'lib/ezil_host/standalone_git.py':('100644 58ec9ab326c7b3734f4834402d2f766b3de863e7','100644 b54d07996810668b54e6aa007edbf00a89daad38'),
        'lib/ezil_host/standalone_git_runtime.py':('100644 8591353fbdedb0569c844333af57c5f1a49c10ce','100644 2996b5a7703b03bb4d73708ca169e422cf990965'),
        'test/mutate.sh':('100755 6fc169ce8ab5015e2aaeafcc900d42d9ed7256dc','100755 dc163e4266cea435bff31c3f0cd3a03ffe4cc160'),
        'test/test-units.sh':('100755 1ad3690a44c6a1fdd75f15933a49605e0c2d203b','100755 adedb61b4475977cb44fff69eb58add1c1faefa1'),
        'test/test_history_stop.py':('100644 a7156588d88c2e10ce4ece5f02b78a4749111c33','100644 35adb455568ad48870c38e5e1f21b39fbc9ab9f0'),
        'test/test_host_resilience.py':('100644 f30ffd16c5c15377068638388924725dfc1b69c0','100644 16c9c704597b3fd45b19f92827606c33d5986042'),
        'test/test_standalone_git.py':('100644 9a5ec1c5fbe57d72c0dbd0c3fb5fcd12b300e0bf','100644 a406d07d8c9ddc30800bc7f001be1929bdc91beb'),
        'test/test_standalone_git_edge.py':('100644 e25c9fa487d186cceaffb3d944d9dce3d20ef4a3','100644 1237865c01c065e419015c1813bd09ffec8751b0'),
    }),
    # main 9ca8b3c0 host tree 7a35e4c5 -> b7700d49: 9 paths (a source comparison; not a claim about the deployed agent).
    ('7a35e4c5ec543abe83b9bccc8c6e5af815e02247','b7700d49c946157cd75c862bce867caf7fd08810',{
        'lib/ezil_host/agent.py':('100644 808dcd7993cd026bee8fc5c24078752ca2a00a69','100644 7d3e661a7cc6169df602bb2fe0085eec75f51abf'),
        'lib/ezil_host/edge.py':('100644 ad563b171cefcce08fa86ec11ea8916a35c0ee34','100644 e621a7861f4f2dbaba2fe303e7222903b0173e5d'),
        'lib/ezil_host/standalone_git.py':(None,'100644 b54d07996810668b54e6aa007edbf00a89daad38'),
        'lib/ezil_host/standalone_git_assets/pin.json':(None,'100644 c167f33cf3cd6766898375ea6bdece74ddce7d55'),
        'lib/ezil_host/standalone_git_assets/stage.py':(None,'100644 8efaa0cab42cfb4fce9310bb137146465cc523da'),
        'lib/ezil_host/standalone_git_assets/supervise.py':(None,'100644 e578c8cd0df336409b609d6c4bf9df120ba913a1'),
        'lib/ezil_host/standalone_git_runtime.py':(None,'100644 2996b5a7703b03bb4d73708ca169e422cf990965'),
        'test/test_standalone_git.py':(None,'100644 a406d07d8c9ddc30800bc7f001be1929bdc91beb'),
        'test/test_standalone_git_edge.py':(None,'100644 1237865c01c065e419015c1813bd09ffec8751b0'),
    }),
    # f27ddff7 (deployed staging R151) diagnostics host tree f3a5a1ba -> b7700d49: 8 paths. The target keeps
    # host_ready()'s full committed-marker binding; f3a5a1ba still compares an exact two-field stamp under 1024/4096 limits.
    ('f3a5a1ba954c56ab31aa0c844cb5719c88905dfc','b7700d49c946157cd75c862bce867caf7fd08810',{
        'README.md':('100644 911d6295f1cc8f68c7a388d6ea9002b7bb1b1a72','100644 ca1728be8a6bfb6dea9ae6846e6c47e568c5853e'),
        'lib/ezil_host/agent.py':('100644 e87ac93fcb723021b758501d7359718c23f37ad4','100644 7d3e661a7cc6169df602bb2fe0085eec75f51abf'),
        'lib/ezil_host/standalone_git.py':('100644 e296b6166662e23e5c0df6c7a1209e81c5fb07d3','100644 b54d07996810668b54e6aa007edbf00a89daad38'),
        'test/mutate.sh':('100755 6fc169ce8ab5015e2aaeafcc900d42d9ed7256dc','100755 dc163e4266cea435bff31c3f0cd3a03ffe4cc160'),
        'test/test-units.sh':('100755 1ad3690a44c6a1fdd75f15933a49605e0c2d203b','100755 adedb61b4475977cb44fff69eb58add1c1faefa1'),
        'test/test_history_stop.py':('100644 a7156588d88c2e10ce4ece5f02b78a4749111c33','100644 35adb455568ad48870c38e5e1f21b39fbc9ab9f0'),
        'test/test_host_resilience.py':('100644 f30ffd16c5c15377068638388924725dfc1b69c0','100644 16c9c704597b3fd45b19f92827606c33d5986042'),
        'test/test_standalone_git_edge.py':('100644 1f5aeb0f84f1afe09393d710e4752d1fd4b00aa9','100644 1237865c01c065e419015c1813bd09ffec8751b0'),
    }),
    # Pending staging release-custody review: R157 20a02206 to fd39133a, Code inference idle hold.
    ('b7700d49c946157cd75c862bce867caf7fd08810','fed9ba92a6bdf6fd956e1cf172d550d9fc4a67a7',{
        'lib/ezil_host/agent.py':('100644 7d3e661a7cc6169df602bb2fe0085eec75f51abf','100644 64d6d21edeca13abe8a41e8b9b95c706bf6b0489'),
        'lib/ezil_host/terminal_work.py':('100644 fd03bb7d3466fe0fa59fc1ca10ce7239c8d3b7c4','100644 97774533318c9d96179b59186fa728d770f3692a'),
        'test/test_terminal_work.py':('100644 d1806bda80bba506ce4f667580502c2c4e75bd6f','100644 225b514cfb73742eb39727181ef13af29feadc2d'),
    }),
    # Staging R160 9d40705a to the signed private assignment checkout and receipt on the same AWS host baseline.
    ('fed9ba92a6bdf6fd956e1cf172d550d9fc4a67a7','2133b294aad918806c29bcf750a726d5dfc4d0f4',{
        'lib/ezil_host/edge.py':('100644 e621a7861f4f2dbaba2fe303e7222903b0173e5d','100644 bca17d8ca5af8c84f01ad766d9140f066b7bf0d9'),
        'lib/ezil_host/standalone_git.py':('100644 b54d07996810668b54e6aa007edbf00a89daad38','100644 ee00a571876cd913082d3a8d7a588152f2941de7'),
        'lib/ezil_host/standalone_git_assets/assignment-preload.py':(None,'100644 7dabfe9e974a50a864c32609e2c7e1e41270a517'),
        'lib/ezil_host/standalone_git_assets/pin.json':('100644 c167f33cf3cd6766898375ea6bdece74ddce7d55','100644 383374d11002c3c054eb8d0917ad15b1d6f65fc8'),
        'lib/ezil_host/standalone_git_assets/supervise.py':('100644 e578c8cd0df336409b609d6c4bf9df120ba913a1','100644 4b0f02c8ca00172413cf4ac5312b1b4c2c3c34bd'),
        'lib/ezil_host/standalone_git_runtime.py':('100644 2996b5a7703b03bb4d73708ca169e422cf990965','100644 6791c5a6e5238cb4df2121b8bf47ab9b0a137b75'),
        'test/test_standalone_git.py':('100644 a406d07d8c9ddc30800bc7f001be1929bdc91beb','100644 f613fb8458a16418c23680492991c48a50252837'),
    }),
    # Staging 1.0.63 99f37bca to the composed private-workbench editor token and app-origin-gated browser sidecar route (27e328f9),
    # plus c0bd8a1e: the browser relay's response cap 16 KiB -> 96 KiB for one masked public tab capture (edge.py, its test),
    # plus 0796da43 + c3a46bb2: the host-verified, digest-pinned, computer/generation-keyed read-only bind of the
    # user-installed Claude Code CLI (vendor_cli.py, its desktop.py hook and test),
    # plus 985398f8: the same host-verified, read-only exec bind of the user-installed official Codex extension's
    # native tree (vendor_codex.py, its pinned manifest, desktop.py hook and test),
    # plus the 1.0.66 Noble apt pin bumps Ubuntu superseded (build-host-ami.sh: util-linux 6.6 -> 6.7, jq .2 -> .3).
    ('2133b294aad918806c29bcf750a726d5dfc4d0f4','cfe605848a4deca39dfa8c23044360c4bd78e760',{
        'ami/build-host-ami.sh':('100755 d4ddd6b0a9ae36372e8a082c2da4f888194eadf7','100755 622d6aed163e4540b91b89dc171d7255c81fecca'),
        'lib/ezil_host/agent.py':('100644 64d6d21edeca13abe8a41e8b9b95c706bf6b0489','100644 92a9d6173414b085aeb75719ffdef55c9d9ccd1b'),
        'lib/ezil_host/desktop.py':('100644 9ab8796b6a1418d1fe5de624d341f8616168fe78','100644 8e0684c04cdd89a0ad669e1a4f84279e728979e7'),
        'lib/ezil_host/edge.py':('100644 bca17d8ca5af8c84f01ad766d9140f066b7bf0d9','100644 f0ca3251af86859f1f67b868baa25bb33a4f2f82'),
        'lib/ezil_host/pool.py':('100644 67140987cff0e97da366995efd2a1de9eef41237','100644 f7291417cc4621749c38874592f648cdef3ee9c2'),
        'lib/ezil_host/vendor_cli.py':(None,'100644 7970415f7f1b6bb1f67e45b1c41faf274ff14d3b'),
        'lib/ezil_host/vendor_codex.py':(None,'100644 c1f5f6a50ab136bb8dad3806c79f54ea2c8d3f17'),
        'lib/ezil_host/vendor_codex_manifest.json':(None,'100644 529c8cbb9228cde838ec769bcd65c5eac0325f2c'),
        'test/run-offline.py':('100644 0b33c046c1784ba3251db91a246ad333dfa2107b','100644 a9afd464539a252cc7d45a52e2669bc38e768e91'),
        'test/test-edge.sh':('100755 7c4eed2c53741574515e0a46e0ac5c97d12dfd06','100755 c962d3474fd0d5edd25620c5febe7e9ced9586d3'),
        'test/test_edge_browser.py':(None,'100644 2d82ce6d6cc1dc26a2345f2e731c885d880f4c1a'),
        'test/test_ice.py':('100644 a88ac32df6ecf04f5324261a16fb9d3fdde688c3','100644 513e11f997a8e1e7933a5d784bf9db2019b1cce7'),
        'test/test_vendor_cli.py':(None,'100644 f8e533bba4cf8441ed283d6a941c7fb370064a0d'),
        'test/test_vendor_codex.py':(None,'100644 44f08ad81b4c25cafeef71757594e0c1a679dd0c'),
    }),
    # Staging 1.0.66 f0e43b43 (cfe60584) to the combined native-provider host de4569e3 (ef7970ed): the AWS Code Browser
    # host a22b9f61 (signed Browser route in agent.py/edge.py/test-edge.sh, its tests), plus the Claude panel managed lane
    # 9753f706 with the panel race fix 6ab7467a (panel_* modules, ezil-panel.service in ezil-host.target, cli.py and
    # desktop.py hooks, their tests), plus 0668faa9 + cdffaca0: build-host-ami.sh bakes claudePanel {} only for the exact
    # staging enroll URL (its test, run by test-units.sh). Replaces the never-deployed cfe60584 -> f4893788 and
    # cfe60584 -> ef7970ed candidate edges. Plus 7b7e52ff + 771e9fc1: vendor_cli.py also accepts the user's own
    # official Claude Code 2.1.337 install (compiled digest, the profile index's active entry, its own bind path;
    # no index shape can raise out of provision), and its test. Replaces the never-promoted cfe60584 -> 90ad652e
    # edge. 32 paths, to host tree a6cee47c.
    ('cfe605848a4deca39dfa8c23044360c4bd78e760','a6cee47ca90d0b9ae92716468f636b0d04b10241',{
        'ami/build-host-ami.sh':('100755 622d6aed163e4540b91b89dc171d7255c81fecca','100755 709131c432a279477852eb5f4568bdbea6fd4560'),
        'lib/ezil_host/agent.py':('100644 92a9d6173414b085aeb75719ffdef55c9d9ccd1b','100644 9ae36102cf24017f948602d807157baf8dd21722'),
        'lib/ezil_host/cli.py':('100644 23d82c44207b9741f346edcca06cf2928aed94fa','100644 0e119843fab43a6bcbb14dfa280f3df67fb201eb'),
        'lib/ezil_host/desktop.py':('100644 8e0684c04cdd89a0ad669e1a4f84279e728979e7','100644 82d4a7d26d0683c865869672cfd9d6041b9df4f6'),
        'lib/ezil_host/edge.py':('100644 f0ca3251af86859f1f67b868baa25bb33a4f2f82','100644 32093ff572e057573e584c6cc00c1b3b7a79999a'),
        'lib/ezil_host/panel_channel.py':(None,'100644 ce27ae399d6406252acd5403669bb328d2d16cac'),
        'lib/ezil_host/panel_forwarder.py':(None,'100644 97bdb303e61dfa74fe8de7b330b7d726868271b1'),
        'lib/ezil_host/panel_intent.py':(None,'100644 390f62b7bc429eeeb4b87d557307e951ad9bdb46'),
        'lib/ezil_host/panel_intent_store.py':(None,'100644 33e924e0a83d8061d350384a645be0d2536231ac'),
        'lib/ezil_host/panel_launch.py':(None,'100644 bdb2b944ea1e5fc54e981876907dfb58c7e1b69c'),
        'lib/ezil_host/panel_runtime.py':(None,'100644 f2e2934bbb69017117617257dbbef92750c32716'),
        'lib/ezil_host/panel_service.py':(None,'100644 957973c568ad0733eeafb40581bdb2ba7053f084'),
        'lib/ezil_host/vendor_cli.py':('100644 7970415f7f1b6bb1f67e45b1c41faf274ff14d3b','100644 8073209825f2b8582c768ccf64fe532ae6613695'),
        'systemd/ezil-host.target':('100644 091dafe51689ecb92f8a0262f75b37e7b9248acf','100644 5358d8739496fa022d0bd160b1ad252677d52e8a'),
        'systemd/ezil-panel.service':(None,'100644 3550d67d65afac9cdff773dafbf2f2ab8ae834aa'),
        'test/aws_browser_route_driver.ts':(None,'100644 945ac72d361152560012e52a8bcfe085d6962ec4'),
        'test/test-edge.sh':('100755 c962d3474fd0d5edd25620c5febe7e9ced9586d3','100755 d3e1bdc5e9fe60574a90f4cda327b55c5092652e'),
        'test/test-units.sh':('100755 adedb61b4475977cb44fff69eb58add1c1faefa1','100755 3714c4902f76dc84de217188abc3b187e4c0b12a'),
        'test/test_ami_agent_config.py':(None,'100644 21f7c48518e37a91d899013b17a09b51b9271534'),
        'test/test_aws_browser_route.py':(None,'100644 1425dd0cdd3a0675fb04d12ff4a2d2fa41f4446d'),
        'test/test_code_browser.py':(None,'100644 a6dac0866e24e2e3234559f2cacc8c9c845140b3'),
        'test/test_code_browser_handshake.py':(None,'100644 712d10fbf5eb2b0350155b0ddab5897d119e6893'),
        'test/test_panel_channel.py':(None,'100644 d9a4e83764730bf815cc21eaf4f3e07e3416c2eb'),
        'test/test_panel_forwarder.py':(None,'100644 423ddaaa7c760730cdaf47ea2d44e164c907f3ad'),
        'test/test_panel_intent.py':(None,'100644 c397579a5cd5a74ce84c6023d438464678a7661e'),
        'test/test_panel_intent_store.py':(None,'100644 cd13da49b3e000caa2706a413b1b20568be40b25'),
        'test/test_panel_launch.py':(None,'100644 bf4d69d6eaa125e0702c3ea081a631b1dcf3b76b'),
        'test/test_panel_runtime.py':(None,'100644 21544adae95b018ab710d958394892e4c6dad12d'),
        'test/test_panel_service.py':(None,'100644 035295eaa9a22199eebfaa698474a6e2c188e0fd'),
        'test/test_standalone_git.py':('100644 f613fb8458a16418c23680492991c48a50252837','100644 66a1edb0199d81f50a008c194bc83790067620f9'),
        'test/test_unit_restart_policy.py':('100644 877cde0cd82827b101f8e11bbf059561b273d5c2','100644 1f4ccf224fe24c1f56a5310e9fcd45ca7d6739af'),
        'test/test_vendor_cli.py':('100644 f8e533bba4cf8441ed283d6a941c7fb370064a0d','100644 7cb1d74e1cf21dd8a74865919592ae117e1df092'),
    }),
    # Staging 1.0.70 c47db3b5 (a6cee47c) to the 1.0.71 Browser checkpoint 267c7caa (83b2f08b): the signed `open-url`
    # agent op and edge route (a checked loopback dev link opened in the desktop's visible Chromium, aws-open-url.ts),
    # its desktop exec, README and test_open_url.py in the normal host suite (test-units.sh). Lane 1 review
    # r1071/HOST-EDGE-REVIEW-a6cee47c.md. 6 paths, to host tree 83b2f08b.
    ('a6cee47ca90d0b9ae92716468f636b0d04b10241','83b2f08bbeb242e1aaf48472e93e57fe44cb8889',{
        'README.md':('100644 ca1728be8a6bfb6dea9ae6846e6c47e568c5853e','100644 5dcc15123ccc128ee8da1342a44a3a0ff515eace'),
        'lib/ezil_host/agent.py':('100644 9ae36102cf24017f948602d807157baf8dd21722','100644 2c8475e383512a9b7bf5a5e5b2d03cfb45653a5e'),
        'lib/ezil_host/desktop.py':('100644 82d4a7d26d0683c865869672cfd9d6041b9df4f6','100644 4f967352d261c2b8feef5856024bd3932ca5890c'),
        'lib/ezil_host/edge.py':('100644 32093ff572e057573e584c6cc00c1b3b7a79999a','100644 fdf1b993a6e059cd2735b6053ab8468c43b13d7c'),
        'test/test-units.sh':('100755 3714c4902f76dc84de217188abc3b187e4c0b12a','100755 15b31ca72570c829b71e1065edfed2b0db1032c4'),
        'test/test_open_url.py':(None,'100644 c7d4540becc7e9aaa40c9524e32a5b7eb2b2c59b'),
    }),
    # Staging 1.0.71 246dfd045 (83b2f08b) to the managed Claude Code panel output ceiling: claudePanel maxTokens 32000
    # (the lower of the staging Gateway's Sonnet 5.5 / Haiku 5.5 output caps) told to the CLI in its sealed launch env
    # as CLAUDE_CODE_MAX_OUTPUT_TOKENS and still enforced by the forwarder, with the two panel tests. 5 paths, to host
    # tree d53370e1.
    ('83b2f08bbeb242e1aaf48472e93e57fe44cb8889','d53370e16335b9ddfdab6659276f0c2f7241f666',{
        'lib/ezil_host/panel_launch.py':('100644 bdb2b944ea1e5fc54e981876907dfb58c7e1b69c','100644 0be614cef30c791d12d0edb653ead31981603104'),
        'lib/ezil_host/panel_runtime.py':('100644 f2e2934bbb69017117617257dbbef92750c32716','100644 4efaca86c64873d9e89b6f8feaaef2d3689f7ace'),
        'lib/ezil_host/panel_service.py':('100644 957973c568ad0733eeafb40581bdb2ba7053f084','100644 31f70fe03d0abdde99485631ae43d1258d48e544'),
        'test/test_panel_launch.py':('100644 bf4d69d6eaa125e0702c3ea081a631b1dcf3b76b','100644 f77b91f17acc25a8cf7868873047d8601c5c998c'),
        'test/test_panel_service.py':('100644 035295eaa9a22199eebfaa698474a6e2c188e0fd','100644 fa6f04b7789359bcce106c70baa8541bc1f921ee'),
    }),
    # Staging 1.0.71 / 1.0.72 (98f5b90d deploys the same host tree 83b2f08b) to the managed Claude Code panel for the
    # 2.1.337 extension (75b3f457): the output ceiling above plus vendor_cli keeping only the CLI version bound into
    # this desktop, panel_service / panel_runtime running that published version, and panel_launch admitting the
    # captured 2.1.337 --safe-mode and --setting-sources=user,project,local sessions, with the four panel tests.
    # 8 paths, to host tree 883a334a.
    ('83b2f08bbeb242e1aaf48472e93e57fe44cb8889','883a334a8efa49771a551af7b324971921d2055a',{
        'lib/ezil_host/panel_launch.py':('100644 bdb2b944ea1e5fc54e981876907dfb58c7e1b69c','100644 6f832aa6c735c80b06e2969fea02e547ea286b75'),
        'lib/ezil_host/panel_runtime.py':('100644 f2e2934bbb69017117617257dbbef92750c32716','100644 d4b0eb4de0207743567828f45e287d53cd9ea61f'),
        'lib/ezil_host/panel_service.py':('100644 957973c568ad0733eeafb40581bdb2ba7053f084','100644 b64ca4334ed665e3af281bb9e05a7e40346aa1f1'),
        'lib/ezil_host/vendor_cli.py':('100644 8073209825f2b8582c768ccf64fe532ae6613695','100644 6944a42e4d11bbddfe0450a671d86f1ae2401674'),
        'test/test_panel_launch.py':('100644 bf4d69d6eaa125e0702c3ea081a631b1dcf3b76b','100644 ab82ad9de6ba7beed89f316d2175a22aad4ba507'),
        'test/test_panel_runtime.py':('100644 21544adae95b018ab710d958394892e4c6dad12d','100644 5043780737e4d37963dfba326516c2e34048b392'),
        'test/test_panel_service.py':('100644 035295eaa9a22199eebfaa698474a6e2c188e0fd','100644 2c30009e78cca257fbf569801c393f354b590911'),
        'test/test_vendor_cli.py':('100644 7cb1d74e1cf21dd8a74865919592ae117e1df092','100644 940002c47f339bb6a4ad12f028203e6c07d07300'),
    }),
    # The output-ceiling candidate (bafc8f36, d53370e1, not deployed) to the same 2.1.337 panel host: the 75b3f457
    # change alone. 8 paths, to host tree 883a334a.
    ('d53370e16335b9ddfdab6659276f0c2f7241f666','883a334a8efa49771a551af7b324971921d2055a',{
        'lib/ezil_host/panel_launch.py':('100644 0be614cef30c791d12d0edb653ead31981603104','100644 6f832aa6c735c80b06e2969fea02e547ea286b75'),
        'lib/ezil_host/panel_runtime.py':('100644 4efaca86c64873d9e89b6f8feaaef2d3689f7ace','100644 d4b0eb4de0207743567828f45e287d53cd9ea61f'),
        'lib/ezil_host/panel_service.py':('100644 31f70fe03d0abdde99485631ae43d1258d48e544','100644 b64ca4334ed665e3af281bb9e05a7e40346aa1f1'),
        'lib/ezil_host/vendor_cli.py':('100644 8073209825f2b8582c768ccf64fe532ae6613695','100644 6944a42e4d11bbddfe0450a671d86f1ae2401674'),
        'test/test_panel_launch.py':('100644 f77b91f17acc25a8cf7868873047d8601c5c998c','100644 ab82ad9de6ba7beed89f316d2175a22aad4ba507'),
        'test/test_panel_runtime.py':('100644 21544adae95b018ab710d958394892e4c6dad12d','100644 5043780737e4d37963dfba326516c2e34048b392'),
        'test/test_panel_service.py':('100644 fa6f04b7789359bcce106c70baa8541bc1f921ee','100644 2c30009e78cca257fbf569801c393f354b590911'),
        'test/test_vendor_cli.py':('100644 7cb1d74e1cf21dd8a74865919592ae117e1df092','100644 940002c47f339bb6a4ad12f028203e6c07d07300'),
    }),
)


def host_agent_tree_id(commit,repo=REPO):
    """The exact Git tree object of a commit's host agent (binds every file, mode and name, not just a delta)."""
    need(manifest.matches(r'[0-9a-f]{40}',commit),'host agent commit unavailable')
    git=lambda *args:subprocess.run(['git','-C',str(repo),*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90,check=False)
    result=git('rev-parse','--verify','--quiet',commit+':'+HOST_AGENT)
    tree=result.stdout.decode().strip()
    need(result.returncode==0 and manifest.matches(r'[0-9a-f]{40}',tree),'host agent commit unavailable')
    kind=git('cat-file','-t',tree)
    need(kind.returncode==0 and kind.stdout.decode().strip()=='tree','host agent tree is not plain files')
    return tree


def host_agent_tree(commit,repo=REPO):
    need(manifest.matches(r'[0-9a-f]{40}',commit),'host agent commit unavailable')
    result=subprocess.run(['git','-C',str(repo),'ls-tree','-r','-z',commit,'--',HOST_AGENT+'/'],
                          stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90,check=False)
    need(result.returncode==0 and result.stdout,'host agent commit unavailable')
    tree={}
    for entry in result.stdout.decode('utf-8').split('\0')[:-1]:
        meta,name=entry.split('\t',1)
        mode,kind,blob=meta.split(' ')
        need(kind=='blob' and name.startswith(HOST_AGENT+'/'),'host agent tree is not plain files')
        tree[name[len(HOST_AGENT)+1:]]=mode+' '+blob
    return tree


def require_host_abi(deployed_commit,bake_commit,repo=REPO):
    """Byte-identical host agent or one complete reviewed delta; never a wider claim."""
    old,new=host_agent_tree(deployed_commit,repo),host_agent_tree(bake_commit,repo)
    delta={name:(old.get(name),new.get(name)) for name in old.keys()|new.keys() if old.get(name)!=new.get(name)}
    if delta in ({},HOST_AGENT_EXCEPTION,HOST_AGENT_STANDALONE_EXCEPTION):return delta
    # A directed map admits only its exact source tree -> exact target tree with exactly its delta.
    source,target=host_agent_tree_id(deployed_commit,repo),host_agent_tree_id(bake_commit,repo)
    need(any(source==expected_source and target==expected_target and delta==expected_delta
             for expected_source,expected_target,expected_delta in HOST_AGENT_DIRECTED_EXCEPTIONS),
         'host agent differs from the deployed agent beyond the reviewed delta')
    return delta


# Release-registry readers (app/src/server/lib/compute/aws-rebase-release.ts). The normal ordering already
# separates the app from the registry: apply_app installs the plan's new app over the UNCHANGED tuple and
# registry, and only promote appends. A registry past the namespace legacy limit (mum 32, prd 26) must never meet an app that
# cannot parse it: every install refuses such an app first, and promote proves the running reader first.
CAPACITY_SOURCE='app/src/server/lib/compute/aws-rebase-release.ts'
CAPACITY_DECLARATION=re.compile(r'^export const REBASE_RELEASE_REGISTRY_CAPACITY = ([1-9][0-9]{0,3});$',re.M)
# The 52-record limit is staging (mum) only; outside it a source that declares the production limit is read by that
# declaration (older sources declared one limit for every namespace).
PRODUCTION_CAPACITY_DECLARATION=re.compile(r'^export const PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY = ([1-9][0-9]{0,3});$',re.M)


def registry_count(d):
    records=d.get('releases',[])
    need(isinstance(records,list),'invalid release registry')
    return len(records)


def source_reader_capacity(git_sha,repo=REPO):
    """Pre-install evidence from the app's exact source commit. Not runtime proof (the probe's readerCapacity is)."""
    need(manifest.matches(r'[0-9a-f]{40}',git_sha),'target app reader capacity unknown')
    git=lambda *args:subprocess.run(['git','-C',str(repo),*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90,check=False)
    blob=git('rev-parse','--verify','--quiet',git_sha+':'+CAPACITY_SOURCE)
    need(blob.returncode==0 and manifest.matches(r'[0-9a-f]{40}',blob.stdout.decode().strip()),'target app reader capacity unknown')
    text=git('cat-file','blob',blob.stdout.decode().strip())
    source=text.stdout.decode('utf-8','replace') if text.returncode==0 else ''
    production=PRODUCTION_CAPACITY_DECLARATION.findall(source) if json_tool.NAMESPACE not in json_tool.COMPACT_NAMESPACES else []
    found=production or CAPACITY_DECLARATION.findall(source)
    need(len(found)==1,'target app reader capacity unknown')
    return int(found[0]),blob.stdout.decode().strip()


# The at-rest registry encoding (registry_codec.py). install-host.sh re-renders app.env with the INSTALLED app's
# runtime render-env.py, so every app installed over a compact-1 secret must expand it to the exact legacy list;
# a pre-codec renderer would render the envelope and the app would refuse its whole lifecycle deployment map.
RENDERER_SOURCE='deploy/aws/os-staging/render-env.py'
RENDERER_CODECS=re.compile(r'^RELEASE_REGISTRY_CODECS = \("release-registry/compact-1",\)$')


def require_renderer_codec(git_sha,repo=REPO):
    """Pre-install evidence from the app's exact source commit: its render-env.py declares compact-1 exactly once
    (one RELEASE_REGISTRY_CODECS assignment line, and that line is the reviewed declaration)."""
    need(manifest.matches(r'[0-9a-f]{40}',git_sha),'target app renderer codec unknown')
    git=lambda *args:subprocess.run(['git','-C',str(repo),*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90,check=False)
    blob=git('rev-parse','--verify','--quiet',git_sha+':'+RENDERER_SOURCE)
    need(blob.returncode==0 and manifest.matches(r'[0-9a-f]{40}',blob.stdout.decode().strip()),'target app renderer codec unknown')
    text=git('cat-file','blob',blob.stdout.decode().strip())
    lines=text.stdout.decode('utf-8','replace').split('\n') if text.returncode==0 else []
    declared=[line for line in lines if line.startswith('RELEASE_REGISTRY_CODECS')]
    need(len(declared)==1 and RENDERER_CODECS.fullmatch(declared[0]) is not None,
         'target app renderer cannot expand the compact release registry')
    return blob.stdout.decode().strip()


def renderer_sha256(git_sha,repo=REPO):
    """sha256 of the app commit's exact render-env.py bytes, after require_renderer_codec proved its declaration."""
    blob=require_renderer_codec(git_sha,repo)
    text=subprocess.run(['git','-C',str(repo),'cat-file','blob',blob],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=90,check=False)
    need(text.returncode==0,'target app renderer codec unknown')
    return hashlib.sha256(text.stdout).hexdigest()


def require_closed_window(ledger_path=None):
    """Registry encoding changes run only between windows: no ledger operation (promotion, rollback, app swap,
    GC or gate-helper step recorded in the ledger) may be pending."""
    latest=load_ledger(Path(ledger_path or LEDGER_PATH))['entries'][-1]
    need(latest.get('state')!='pending','release window open: a ledger operation is pending')


def bind_running_app(git_sha,tag,directory,count,repo=REPO):
    """Read-only protected probe binding --running-app-sha to what actually runs: served health, container, compose tag
    and image are that build, admission is gated, the host is quiescent, its reader covers the registry, and the
    INSTALLED runtime render-env.py is byte-identical to that commit's codec renderer."""
    need(manifest.matches(r'[0-9a-f]{40}',git_sha),'compact encoding requires --running-app-sha of the running app')
    need(directory is not None and isinstance(tag,str),'compact encoding requires --running-app-tag and --evidence-dir')
    expected=renderer_sha256(git_sha,repo)
    observed=rebase_ssm.run(Path(directory),'registry-encoding-probe-'+git_sha[:12],rebase_app.probe_body(tag),True,aws,json_tool.write,fresh=True)
    need(isinstance(observed,dict) and observed.get('killSwitch')=='1' and observed.get('lockFree') is True
         and observed.get('gitSha')==observed.get('servedSha')==git_sha and observed.get('composeTag')==tag
         and manifest.matches(r'sha256:[0-9a-f]{64}',observed.get('imageId'))
         and observed['imageId']==observed.get('tagImageId')==observed.get('composeImageId'),
         'running app is not the --running-app-sha build')
    need(observed.get('rendererSha256')==expected,'installed runtime renderer is not the --running-app-sha codec renderer')
    require_runtime_capacity(observed,count)
    return observed


def require_reader_capacity(count,git_sha,repo=REPO):
    """Before any install or registry write. At or below the legacy limit every app reads the registry,
    so rollbacks to a legacy-limit reader stay allowed until the registry passes that namespace limit."""
    if count<=json_tool.legacy_registry_capacity():return None
    capacity,blob=source_reader_capacity(git_sha,repo)
    need(capacity>=count,'target app cannot read the live release registry')
    return {'capacity':capacity,'blob':blob}


def require_runtime_capacity(result,count):
    """After an install or readback: the running build's own /api/health capacity (rebase_app NODE).
    A missing or null readerCapacity is the legacy ABI and is only accepted at or below the legacy limit."""
    if count<=json_tool.legacy_registry_capacity():return
    capacity=result.get('readerCapacity') if isinstance(result,dict) else None
    need(type(capacity) is int and capacity>=count,'running app reader capacity is below the live release registry')


def prospective_count(d,records):
    """Registry size after promote appends these records (edit_release_secret never drops one)."""
    key=lambda r:(r['lowerImageDigest'],r['amiId'])
    retained={key(r) for r in d.get('releases',[])}
    return registry_count(d)+len({key(r) for r in records}-retained)


def probe_plan_app(path,plan,operation,count):
    """The protected read-only host probe: the running build is the plan app (source, compose tag, one image)."""
    app=plan['rollout']['app']
    observed=rebase_ssm.run(Path(path).parent,operation,rebase_app.probe_body(app['tag']),True,aws,json_tool.write,fresh=True)
    need(isinstance(observed,dict) and observed.get('killSwitch')=='1' and observed.get('lockFree') is True
         and observed.get('gitSha')==observed.get('servedSha')==app['gitSha'] and observed.get('composeTag')==app['tag']
         and manifest.matches(r'sha256:[0-9a-f]{64}',observed.get('imageId'))
         and observed['imageId']==observed.get('tagImageId')==observed.get('composeImageId'),
         'running app is not the plan-bound apply-app build')
    require_runtime_capacity(observed,count)
    return observed


def require_reader_promotion(path,plan,count,apply,generation,deployed_agent):
    """Promote past the legacy limit only over a proven reader: the plan-bound apply-app receipt (which
    recorded the image installed from the plan's checksum-pinned artifact), the plan app's source, the
    reviewed host-agent delta, and a fresh protected probe showing that same image still running."""
    if count<=json_tool.legacy_registry_capacity():return
    app=plan['rollout']['app']
    need(app['gitSha']==plan['bake']['agentCommit'],'app and host must use the same reviewed integrated source commit')
    require_host_abi(deployed_agent,plan['bake']['agentCommit'])
    require_reader_capacity(count,app['gitSha'])
    receipt=require_receipt(path,'apply-app')
    need(type(receipt.get('readerCapacity')) is int and receipt['readerCapacity']>=count
         and manifest.matches(r'sha256:[0-9a-f]{64}',receipt.get('imageId')),
         'apply-app receipt does not prove a reader for the larger registry')
    if not apply:return
    observed=probe_plan_app(path,plan,'promote-reader-probe-g'+str(generation),count)
    need(observed['imageId']==receipt['imageId'],'running image is not the image apply-app installed')


def app_operation(path,plan,operation,apply,expected=None,install=True,generation=None):
    need(plan['rollout'] is not None,'plan requires --rollout with reviewed staged change sets and app artifact')
    body=rebase_app.body(safe_path(REPO/'deploy/aws/os-staging/install-host.sh').read_text(),plan['rollout']['app'],expected,install)
    if generation is not None:
        legacy_path = Path(path).parent / (operation + '-ssm.json')
        operation += '-g' + str(generation)
        transport_path = Path(path).parent / (operation + '-ssm.json')
        # Only an admitted legacy plan may import its own old transport evidence.
        if 'ledgerGeneration' not in plan and legacy_path.exists() and not transport_path.exists():
            legacy = manifest.read(safe_path(legacy_path))
            if legacy.get('sha256') == hashlib.sha256(body.encode('utf-8')).hexdigest() and apply:
                json_tool.write(transport_path, {**legacy, 'operation': operation})
    result=rebase_ssm.run(Path(path).parent,operation,body,apply,aws,json_tool.write,fresh=not install)
    if result is not None:
        need(result['killSwitch']=='1','app admission gate is not active')
        if install:need(result['gitSha']==plan['rollout']['app']['gitSha'],'installed app commit mismatch')
        if expected is not None:need(result['deployment']==expected,'running app deployment mismatch')
        if install:
            observed=app_operation(path,plan,operation+'-verify',True,expected,install=False)
            need(observed['gitSha']==plan['rollout']['app']['gitSha'],'current app source commit changed')
            result=observed
    return result


def apply_cloud(path,phase,apply):
    plan=load_plan(path)
    need(plan['rollout'] is not None,'reviewed rollout artifacts required')
    require_receipt(path,'apply-schema')
    if phase=='apply-workflows':require_receipt(path,'apply-identity')
    with json_tool.app_secret_lock() as fd:
        envelope=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        _,d=secret_deployment(envelope)
        static_deployment(plan,d)
        deployed,_=live_roles(path,plan,d)
        # Verify the running app is gated, not merely a pending secret update.
        app_operation(path,plan,phase+'-gate',apply,install=False)
        results={}
        for name in (('identity',) if phase=='apply-identity' else ('foundation','workflows')):
            spec=dict(plan['rollout']['stacks'][name],amiId=plan['amiId'],sourceAmiId=deployed['amiId'])
            results[name]=cfn.execute(name,spec,Path(path).parent,apply,aws,json_tool.write,digest,pool_iam=plan['rollout'])
        if apply and phase=='apply-workflows':
            evidence=readbacks(plan);final_manifest(plan,evidence)
            source=deployed
            prior=aws('ec2','describe-launch-template-versions','--launch-template-id',source['launchTemplateId'],'--versions',source['launchTemplateVersion'])['LaunchTemplateVersions']
            need(len(prior)==1,'source launch template missing')
            a=prior[0]['LaunchTemplateData'];b=evidence['template']['LaunchTemplateVersions'][0]['LaunchTemplateData']
            need(a['ImageId']==source['amiId'] and {k:v for k,v in a.items() if k!='ImageId'}=={k:v for k,v in b.items() if k!='ImageId'},'foundation launch data changed outside AMI')
            results['readbacks']=evidence
        check=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        need(check['VersionId']==envelope['VersionId'],'app secret changed during rollout')
    need(load_plan(path)==plan,'plan changed during cloud deployment')
    if apply:write_receipt(path,phase,results)


def apply_app(manifest_path,apply,ledger_path=None):
    ledger_path=ledger_path or LEDGER_PATH
    path=Path(manifest_path).parent/'rebase-plan.json';plan=load_plan(path)
    value=manifest.load(manifest_path,target=not plan['maintenance'],repository=json_tool.REPOSITORY)
    need(final_manifest(plan,readbacks(plan),value['createdAt'])==value,'final manifest readbacks changed')
    for phase in ('apply-schema','apply-identity','apply-workflows'):require_receipt(path,phase)
    with json_tool.app_secret_lock() as fd:
        envelope=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        outer,d=secret_deployment(envelope)
        # The plan app's installer re-renders app.env from this secret: a compact-1 registry needs its renderer.
        if json_tool.registry_compact(outer):require_renderer_codec(plan['rollout']['app']['gitSha'])
        static_deployment(plan,d)
        ledger=ledger_admit(ledger_path,path,plan,envelope,d,'apply-app')
        deployed,_=live_roles(path,plan,d,deployed=False)
        # Current-plan retries can observe its target after its own promotion.
        latest=completed_entries(ledger)[-1]
        own_promoted=latest['planSha256']==digest(path) and latest['tuple']==ledger_tuple(value)
        manifest.promoted_release(d,value if own_promoted else deployed)
        # The normal mixed phase: the plan's new app over the unchanged tuple and registry. Refuse an app that
        # could not parse the live registry before anything is written or installed.
        count=registry_count(d)
        require_reader_capacity(count,plan['rollout']['app']['gitSha'])
        future=prospective_count(d,[value])
        if future>json_tool.legacy_registry_capacity():
            # Its promotion will pass the legacy limit: the new app meets hosts on the deployed agent first,
            # and must parse the registry its promotion will write.
            require_host_abi(deployed['agentCommit'],plan['bake']['agentCommit'])
            require_reader_capacity(future,plan['rollout']['app']['gitSha'])
        ledger,generation=begin_operation(ledger_path,ledger,path,plan,'apply-app',envelope,d,d,apply,fd)
        result=app_operation(path,plan,'apply-app',apply,rebase_app.public_deployment(d),generation=generation)
        check=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        need(check['VersionId']==envelope['VersionId'],'secret changed during app deployment')
        if apply:
            need(result is not None,'app verification missing')
            require_runtime_capacity(result,count)
            if future>json_tool.legacy_registry_capacity():
                # Bind the image just installed from the plan's checksum-pinned artifact to this receipt;
                # promote past the legacy limit requires that same image still running.
                observed=probe_plan_app(path,plan,'apply-app-reader-probe-g'+str(generation),future)
                result={**result,'imageId':observed['imageId']}
            write_receipt(path,'apply-app',result)
            append_ledger(ledger_path,ledger,path,plan,'apply-app',check,d,result['gitSha'])
    need(load_plan(path)==plan,'plan changed during app deployment')


def source_readbacks(value):
    response=aws('ec2','describe-images','--image-ids',value['amiId'],'--owners',json_tool.ACCOUNT)
    need(not response.get('NextToken'), 'source AMI readback incomplete')
    image=response['Images']
    need(len(image)==1 and all(image[0].get(k)==v for k,v in {'ImageId':value['amiId'],'OwnerId':json_tool.ACCOUNT,'Public':False,'State':'available','Architecture':'x86_64'}.items()),'rollback AMI mismatch')
    response=aws('ec2','describe-launch-template-versions','--launch-template-id',value['launchTemplateId'],'--versions',value['launchTemplateVersion'])
    need(not response.get('NextToken'), 'source launch-template readback incomplete')
    versions=response['LaunchTemplateVersions']
    need(len(versions)==1 and str(versions[0]['VersionNumber'])==value['launchTemplateVersion'] and versions[0]['LaunchTemplateId']==value['launchTemplateId'] and versions[0]['LaunchTemplateData']['ImageId']==value['amiId'],'rollback launch template mismatch')
    context.scope(value)
    for key in VERSION_KEYS:
        if value[key] is None:continue
        versions=aws('stepfunctions','list-state-machine-versions','--state-machine-arn',value[key].rsplit(':',1)[0])
        need(not versions.get('nextToken') and value[key] in [v['stateMachineVersionArn'] for v in versions['stateMachineVersions']],'rollback version missing')
        workflow=aws('stepfunctions','describe-state-machine','--state-machine-arn',value[key])
        need(workflow['type']=='STANDARD' and workflow['status']=='ACTIVE' and workflow['stateMachineArn'] in (value[key],value[key].rsplit(':',1)[0]),'rollback workflow mismatch')


def promote(manifest_path,apply,rollback=False,ledger_path=None):
    ledger_path=ledger_path or LEDGER_PATH
    path=Path(manifest_path).parent/'rebase-plan.json';plan=load_plan(path)
    need(not plan['maintenance'],'maintenance releases are source artifacts; do not authorize a rebase target')
    target=manifest.load(manifest_path,target=True,repository=json_tool.REPOSITORY)
    if not rollback:
        need(final_manifest(plan,readbacks(plan),target['createdAt'])==target,'target manifest no longer matches readbacks')
    for phase in ('apply-schema','apply-identity','apply-workflows','apply-app'):require_receipt(path,phase)
    source,predecessor=plan_roles(path,plan)
    source_readbacks(source)
    journal_path=Path(path).parent/'rebase-promotion.json'
    journal=manifest.read(journal_path) if journal_path.exists() else None
    if journal and not rollback:need(journal['status']!='rolled-back','release was rolled back; a new promotion requires a new reviewed plan')
    if journal:need(journal['planSha256']==digest(path) and journal['source']==source and journal['target']==target,'promotion journal drift')
    need(not rollback or journal is not None,'rollback requires the durable promotion journal')
    with json_tool.app_secret_lock() as fd:
        envelope=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        outer,d=secret_deployment(envelope)
        # promote-app/rollback-app re-install the plan app and re-render app.env; edit_release_secret keeps the
        # compact-1 encoding it found, and the readbacks below compare that encoded secret.
        if json_tool.registry_compact(outer):require_renderer_codec(plan['rollout']['app']['gitSha'])
        static_deployment(plan,d)
        operation='rollback' if rollback else 'promote-canary'
        ledger=ledger_admit(ledger_path,path,plan,envelope,d,operation)
        live_roles(path,plan,d,deployed=False)
        current=json_tool.pair({'settings':{'deployment':d}})
        if journal is None:
            manifest.promoted_release(d,source)
            journal={'schemaVersion':1,'planSha256':digest(path),'source':source,'target':target,'before':current,
                     'after':{k:target[k] for k in manifest.PROMOTION},'beforeDeployment':rebase_app.public_deployment(d),'status':'planned'}
        before,after=(journal['after'],journal['before']) if rollback else (journal['before'],journal['after'])
        need(current in (before,after),'complete deployment tuple drift')
        try:
            updated=json_tool.edit_release_secret(envelope,before,after,[source,predecessor,target])
        except ValueError as error:
            # Bytes, not the count, fill the legacy at-rest form (49th record): name the reviewed encoding change.
            if str(error)==json_tool.LEGACY_REGISTRY_FULL:
                raise ValueError('app SecretString exceeds Secrets Manager 65536-byte limit; legacy release registry encoding is full: run json-tool.py secret-registry-encoding compact first') from None
            raise
        _,next_d=secret_deployment({'SecretString':json.dumps(updated)})
        # Past the legacy limit only after apply-app proved the running reader (rollback keeps that same app).
        count=registry_count(next_d)
        # plan_roles returns (deployed, source): `source` here is the deployed release whose agent hosts still run.
        require_reader_promotion(path,plan,count,apply,ledger['entries'][-1]['generation']+1,source['agentCommit'])
        journal['rollbackDeployment' if rollback else 'afterDeployment']=rebase_app.public_deployment(next_d)
        ledger,generation=begin_operation(ledger_path,ledger,path,plan,operation,envelope,d,next_d,apply,fd)
        if not apply:
            print('DRY RUN: complete tuple and retained release registry verified under secret lock');return
        journal['status']='rollback-pending' if rollback else 'promotion-pending';json_tool.write(journal_path,journal)
        # Recheck every pinned input before the only secret write.
        need(load_plan(path)==plan,'plan changed before promotion')
        check=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        need(check['VersionId']==envelope['VersionId'],'secret changed before CAS')
        if manifest.loads(envelope['SecretString'])!=updated and json_tool.compact_write(outer,updated):
            # A compact-1 registry commits only if AWSCURRENT is still exactly the version read above (secret_cas).
            json_tool.conditional_commit(lambda args,payload=None:json_tool.secret_aws(args,payload,lock_fd=fd),envelope,updated)
            envelope=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
            need(manifest.loads(envelope['SecretString'])==updated,'secret verification failed; admission remains gated')
        elif manifest.loads(envelope['SecretString'])!=updated:
            result=json_tool.secret_aws(['put-secret-value','--cli-input-json','file:///dev/stdin','--output','json'],json.dumps({'SecretId':json_tool.SECRET,'SecretString':json.dumps(updated,separators=(',',':'))}),lock_fd=fd)
            envelope=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
            need(envelope['VersionId']==result['VersionId'] and manifest.loads(envelope['SecretString'])==updated,'secret verification failed; admission remains gated')
        app_result=app_operation(path,plan,'rollback-app' if rollback else 'promote-app',True,rebase_app.public_deployment(next_d),generation=generation)
        check=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        need(check['VersionId']==envelope['VersionId'] and manifest.loads(check['SecretString'])==updated,'app secret drift after restart')
        need(app_result is not None,'app verification missing')
        require_runtime_capacity(app_result,count)
        journal['status']='rolled-back' if rollback else 'promoted';json_tool.write(journal_path,journal)
        append_ledger(ledger_path,ledger,path,plan,operation,check,next_d,app_result['gitSha'])
    print('Full deployment tuple and registry verified; admission remains gated for the lead canary')


def ledger_reconcile(path, apply=False, ledger_path=None):
    ledger_path = Path(ledger_path or LEDGER_PATH)
    path = safe_path(path)
    plan = load_plan(path)
    with json_tool.app_secret_lock() as fd:
        ledger = load_ledger(ledger_path)
        pending = ledger['entries'][-1]
        need(pending.get('state') == 'pending' and pending['planSha256'] == digest(path), 'ledger-reconcile requires this plan pending entry')
        need(pending['operation'] not in APP_OPERATIONS, 'app operation pending; run app-swap-reconcile')
        need(rebase_ssm.generation_terminal(path.parent, pending['generation'], aws), 'remote command not terminal; wait or cancel')
        envelope = json_tool.secret_aws(['get-secret-value', '--secret-id', json_tool.SECRET, '--output', 'json'], lock_fd=fd)
        _, d = secret_deployment(envelope)
        result = live_app(path, plan, 'ledger-reconcile-g' + str(pending['generation']), envelope, fd)
        observed = observed_state(envelope, d, result['gitSha'])
        if pending['operation'] == 'registry-gc':
            import registry_gc
            registry_gc.verify_reconciliation(path, pending, d, result)
        expected_match = state_matches(observed, pending['expected'])
        before_match = state_matches(observed, pending['before'])
        if observed['tuple'] == pending['expected']['tuple'] and pending['operation'] in ('promote-canary', 'rollback'):
            # The secret already matches the expected tuple. Use the normal completion
            # projection, preserving fields absent from legacy deployments.
            expected_deployment = rebase_app.public_deployment(d)
            need(result.get('deployment') == expected_deployment, 'secret written; app not yet adopted — resume the same operation')
        if not expected_match and not before_match:
            # Only tuple key names and source SHAs; never emit secret contents.
            diff = {name: {'tupleKeys': [k for k in manifest.PROMOTION if observed['tuple'][k] != pending[name]['tuple'][k]],
                           'gitSha': {'live': observed['appGitSha'], 'recorded': pending[name]['appGitSha']}}
                    for name in ('before', 'expected')}
            diff['secretVersionChanged'] = observed['secretVersionId'] != pending['before']['secretVersionId']
            print(json.dumps(diff, sort_keys=True))
        need(expected_match or before_match, 'manual reconciliation required')
        state = 'completed' if expected_match else 'aborted'
        if apply:
            # Restore phase evidence before closing the fence, including a lost completion append.
            if state == 'completed' and pending['operation'] == 'apply-app':
                write_receipt(path, 'apply-app', result)
            journal_path = path.parent / 'rebase-promotion.json'
            if pending['operation'] in ('promote-canary', 'rollback') and journal_path.exists():
                journal = manifest.read(safe_path(journal_path))
                need(journal['planSha256'] == digest(path), 'reconciliation journal belongs to another plan')
                rollback = pending['operation'] == 'rollback'
                journal['status'] = ('rolled-back' if rollback else 'promoted') if state == 'completed' else ('promoted' if rollback else 'planned')
                json_tool.write(journal_path, journal)
            append_ledger(ledger_path, ledger, path, plan, pending['operation'], envelope, d, result['gitSha'], state)
        print(('Ledger reconciled: ' if apply else 'DRY RUN: would append ') + state)


def ledger_init(manifest_path, apply, ledger_path=None):
    ledger_path=Path(ledger_path or LEDGER_PATH)
    path=Path(manifest_path).parent/'rebase-plan.json'
    plan=load_plan(path)
    target=manifest.load(manifest_path,target=True,repository=json_tool.REPOSITORY)
    source,_=plan_roles(path,plan)
    journal=manifest.read(safe_path(path.parent/'rebase-promotion.json'))
    need(journal['status']=='promoted' and journal['planSha256']==digest(path) and journal['source']==source and journal['target']==target,
         'ledger-init requires this plan promoted journal')
    need(journal['after']=={k:target[k] for k in manifest.PROMOTION},'ledger-init journal target mismatch')
    receipt=require_receipt(path,'apply-app')
    with json_tool.app_secret_lock() as fd:
        need(not ledger_path.exists() and not ledger_path.is_symlink(),'promotion ledger already exists')
        envelope=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        _,d=secret_deployment(envelope)
        need(json_tool.pair({'settings':{'deployment':d}})==journal['after'],'ledger-init live tuple mismatch')
        # On apply, inspect the running app without installing. Dry-run uses the retained receipt.
        observed=app_operation(path,plan,'ledger-init-readback',apply,rebase_app.public_deployment(d),install=False)
        git_sha=(observed or receipt)['gitSha']
        check=json_tool.secret_aws(['get-secret-value','--secret-id',json_tool.SECRET,'--output','json'],lock_fd=fd)
        need(check==envelope and load_plan(path)==plan,'ledger-init inputs changed during readback')
        entry=ledger_entry(path,'promote-canary',check,d,git_sha,1)
        if apply:
            ledger_path.parent.mkdir(parents=True,exist_ok=True)
            json_tool.write(ledger_path,{'schemaVersion':1,'entries':[entry]})
            print('Promotion ledger initialized at generation 1')
        else:
            print('DRY RUN: promoted journal and live tuple verified; add --apply to initialize ledger')


def ledger_adopt_app(git_sha, source_repo, apply=False, ledger_path=None):
    need(manifest.matches(r'[0-9a-f]{40}', git_sha), 'ledger-adopt-app requires a 40-hex git SHA')
    ledger_path = Path(ledger_path or LEDGER_PATH)
    with json_tool.app_secret_lock() as fd:
        need(ledger_path.is_file(), 'ledger-adopt-app requires an existing ledger')
        ledger = load_ledger(ledger_path)
        latest = ledger['entries'][-1]
        need(latest.get('state', 'completed') == 'completed', 'ledger-adopt-app requires a completed latest entry')
        envelope = json_tool.secret_aws(['get-secret-value', '--secret-id', json_tool.SECRET, '--output', 'json'], lock_fd=fd)
        _, d = secret_deployment(envelope)
        before = observed_state(envelope, d, latest['appGitSha'])
        need(before['tuple'] == latest['tuple'], 'ledger-adopt-app tuple drift')
        need(before['registrySha256'] == latest.get('registrySha256'), 'ledger-adopt-app registry drift')
        # Readback requires artifact-shaped inputs, but never uses them to install.
        plan = {'rollout': {'app': {'tag': 'ledger-adopt-app', 'gitSha': git_sha, 'checksumSha256': '0' * 64}}}
        generation = latest['generation'] + 1
        result = app_operation(ledger_path, plan, 'ledger-adopt-app-g' + str(generation) + '-' + git_sha[:12],
                               True, rebase_app.public_deployment(d), install=False)
        need(result is not None and result.get('gitSha') == git_sha, 'ledger-adopt-app live git SHA mismatch')
        # Never adopt an out-of-band app that cannot parse the live registry.
        require_runtime_capacity(result, registry_count(d))
        need(git_sha != latest['appGitSha'], 'ledger-adopt-app already recorded')
        ancestor = subprocess.run(['git', '-C', str(source_repo), 'merge-base', '--is-ancestor', latest['appGitSha'], git_sha],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90, check=False)
        need(ancestor.returncode == 0, 'ledger-adopt-app requires a forward descendant')
        check = json_tool.secret_aws(['get-secret-value', '--secret-id', json_tool.SECRET, '--output', 'json'], lock_fd=fd)
        need(check == envelope, 'ledger-adopt-app inputs changed during readback')
        expected = observed_state(envelope, d, git_sha)
        entry = {'generation': generation, 'planSha256': 'app-adopt:' + git_sha, 'operation': 'app-adopt', 'state': 'completed',
                 'before': before, 'expected': expected, **expected}
        if apply:
            write_ledger_append(ledger_path, ledger, entry)
        print(('Ledger appended: ' if apply else 'DRY RUN: would append ') +
              f'app-adopt completed generation {generation}, app {latest["appGitSha"]} -> {git_sha}')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('operation', choices=('plan', 'finalize', 'apply-schema', 'apply-identity', 'apply-workflows', 'apply-app', 'promote-canary', 'rollback', 'ledger-init', 'ledger-reconcile', 'ledger-adopt-app', 'source-init',
                                              'app-swap', 'app-swap-reconcile', 'app-archive-check'))
    parser.add_argument('--release-dir', type=Path)
    parser.add_argument('--plan', type=Path)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--namespace', choices=('mum', 'prd'), default='mum')
    parser.add_argument('--config', type=Path)
    parser.add_argument('--identity-config', type=Path)
    parser.add_argument('--expect-system-id')
    parser.add_argument('--rollout', type=Path)
    parser.add_argument('--ledger', type=Path)
    parser.add_argument('--build-arn')
    parser.add_argument('--app-artifact', type=Path)
    parser.add_argument('--expect-secret-version')
    parser.add_argument('--git-sha')
    parser.add_argument('--source-repo', type=Path)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--checksum', type=Path)
    parser.add_argument('--runtime', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    use_namespace(args.namespace)
    args.config = args.config or Path(f'/root/ezil-aws-{args.namespace}/config/lifecycle.{args.namespace}.json')
    args.identity_config = args.identity_config or Path(f'/root/ezil-aws-{args.namespace}/config/identity.{args.namespace}.json')
    args.ledger = args.ledger or LEDGER_PATH
    for value in vars(args).values():
        if isinstance(value, Path): context.path(value)
    if args.operation == 'source-init':
        import rebase_source
        need(args.manifest is not None and args.build_arn is not None and args.app_artifact is not None, 'source-init requires manifest, build ARN and app artifact')
        rebase_source.initialize(sys.modules[__name__], args.manifest, args.config, args.build_arn, args.app_artifact, args.ledger, args.apply, args.expect_secret_version)
        return
    if args.operation in ('app-swap', 'app-swap-reconcile', 'app-archive-check'):
        need(args.namespace == 'mum', 'app-swap is staging-only; use the production installer')
        import rebase_app_swap
        rebase_app_swap.cli(args)
        return
    if args.operation == 'plan':
        need(args.release_dir is not None and args.plan is None and args.manifest is None, 'plan requires --release-dir')
        make_plan(args.release_dir, args.config, args.identity_config, args.expect_system_id, args.rollout, args.ledger)
    elif args.operation == 'apply-schema':
        need(args.plan is not None and args.manifest is None, 'apply-schema requires --plan')
        apply_schema(args.plan, args.apply)
    elif args.operation == 'finalize':
        need(args.plan is not None and args.manifest is None, 'finalize requires --plan')
        finalize(args.plan, args.apply)
    elif args.operation in ('apply-identity','apply-workflows'):
        need(args.plan is not None and args.manifest is None,'cloud deployment requires --plan')
        apply_cloud(args.plan,args.operation,args.apply)
    elif args.operation=='apply-app':
        need(args.manifest is not None and args.plan is None,'apply-app requires --manifest')
        apply_app(args.manifest,args.apply,args.ledger)
    elif args.operation=='ledger-init':
        need(args.manifest is not None and args.plan is None,'ledger-init requires --manifest')
        ledger_init(args.manifest,args.apply,args.ledger)
    elif args.operation=='ledger-reconcile':
        need(args.plan is not None and args.manifest is None,'ledger-reconcile requires --plan')
        ledger_reconcile(args.plan,args.apply,args.ledger)
    elif args.operation=='ledger-adopt-app':
        need(args.git_sha is not None and args.source_repo is not None and args.plan is None and args.manifest is None,
             'ledger-adopt-app requires --git-sha and --source-repo')
        ledger_adopt_app(args.git_sha,args.source_repo,args.apply,args.ledger)
    else:
        need(args.manifest is not None and args.plan is None,'promotion/rollback requires --manifest')
        promote(args.manifest,args.apply,args.operation=='rollback',args.ledger)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired) as error:
        public_reasons = PUBLIC_REASONS
        reason = str(error) if isinstance(error, ValueError) and str(error) in public_reasons else 'release refused'
        print('ERROR: '+reason+'; check reviewed inputs, staging identity and published readbacks. Inspect retained phase journals before retrying.', file=sys.stderr)
        sys.exit(1)
