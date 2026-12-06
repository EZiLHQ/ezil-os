"""At-rest encoding `release-registry/compact-1` for the app secret's release registry (REGISTRY-CODEC.md).

Pure representation: no SDK, network, environment or credentials, standard library only. Both directions
fail closed. encode() refuses unless decoding its result reproduces the input list byte for byte (lossless);
decode() refuses unless re-encoding its result reproduces the envelope byte for byte (one canonical form).
Callers still run the existing record, duplicate-pair, ordering and capacity validators on the decoded list.
"""
import json
import re

CODEC = 'release-registry/compact-1'
ENVELOPE_KEYS = ('codec', 'accountId', 'region', 'namespace', 'launchTemplateId', 'repository', 'records')
# rebase-source-release.schema.json property order; a decoded record has exactly these keys in this order.
RECORD_KEYS = ('schemaVersion', 'accountId', 'region', 'namespace', 'amiId', 'recipeVersion', 'lowerImageDigest',
               'lowerImageRef', 'previousLowerImageDigest', 'previousLowerImageRef', 'agentCommit',
               'stateMachineVersionArn', 'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn',
               'launchTemplateId', 'launchTemplateVersion', 'createdAt')
# Workflow machine name suffix per ARN slot (tuple elements 5, 6, 7).
MACHINES = (('stateMachineVersionArn', 'lifecycle'), ('preparationStateMachineVersionArn', 'rebase-preparation'),
            ('recoveryStateMachineVersionArn', 'recovery'))
HEADER = {'accountId': r'[0-9]{12}', 'region': r'[a-z]{2}-[a-z]+-[0-9]', 'namespace': r'[a-z][a-z0-9]{0,20}',
          'launchTemplateId': r'lt-[0-9a-f]{17}'}
VERSION = r'[1-9][0-9]*'
# One (pattern, nullable) per tuple element, in tuple order.
ELEMENTS = ((r'[0-9a-f]{17}', False), (r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)', False),
            (r'[0-9a-f]{64}', False), (r'[0-9a-f]{64}', True), (r'[0-9a-f]{40}', False),
            (VERSION, False), (VERSION, True), (VERSION, True), (r'[1-9][0-9]{0,9}', False),
            (r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z', False))


def need(ok, message):
    if not ok:
        raise ValueError(message)


def compact_json(value):
    """The compact-separator JSON both rules compare (ASCII is required, so ensure_ascii does not matter)."""
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode('utf-8')


def matches(pattern, value):
    # re's [0-9]/[a-z] classes are ASCII-only; fullmatch anchors both ends (no trailing-newline `$` gap).
    return isinstance(value, str) and value.isascii() and re.fullmatch(pattern, value) is not None


def is_envelope(value):
    """Any JSON object in the registry slot is an envelope: it decodes or it is refused, never read as empty or legacy."""
    return isinstance(value, dict)


def _machine(header, suffix):
    return f"arn:aws:states:{header['region']}:{header['accountId']}:stateMachine:ezil-{header['namespace']}-{suffix}:"


def _strip(value, prefix, nullable=False):
    """Drop a derived prefix while building an envelope; anything not of the derived shape is unrepresentable."""
    if nullable and value is None:
        return None
    need(isinstance(value, str) and value.startswith(prefix), 'release record is not representable in ' + CODEC)
    return value[len(prefix):]


def _build(records):
    """Envelope from a legacy list, by prefix removal only. The rules below decide whether it is faithful."""
    need(isinstance(records, list) and bool(records) and all(isinstance(r, dict) for r in records),
         'release record is not representable in ' + CODEC)
    first = records[0]
    header = {key: first.get(key) for key in HEADER}
    need(all(isinstance(v, str) for v in header.values()) and isinstance(first.get('lowerImageRef'), str)
         and '@' in first['lowerImageRef'], 'release record is not representable in ' + CODEC)
    repository = first['lowerImageRef'].rsplit('@', 1)[0]
    image = repository + '@sha256:'
    tuples = []
    for r in records:
        tuples.append([_strip(r.get('amiId'), 'ami-'), r.get('recipeVersion'),
                       _strip(r.get('lowerImageDigest'), 'sha256:'),
                       _strip(r.get('previousLowerImageDigest'), 'sha256:', nullable=True),
                       r.get('agentCommit'),
                       *(_strip(r.get(key), _machine(header, suffix), nullable=key != 'stateMachineVersionArn')
                         for key, suffix in MACHINES),
                       r.get('launchTemplateVersion'), r.get('createdAt')])
        # The image references are not stored: they must be exactly the repository-derived values.
        need(r.get('lowerImageRef') == image + (tuples[-1][2] or '') and
             r.get('previousLowerImageRef') == (None if tuples[-1][3] is None else image + tuples[-1][3]),
             'release record is not representable in ' + CODEC)
    return {'codec': CODEC, 'accountId': header['accountId'], 'region': header['region'],
            'namespace': header['namespace'], 'launchTemplateId': header['launchTemplateId'],
            'repository': repository, 'records': tuples}


def _expand(envelope):
    """Strict structural check of every envelope field and tuple element, then the derived legacy records."""
    need(isinstance(envelope, dict) and list(envelope) == list(ENVELOPE_KEYS), 'invalid release registry envelope')
    need(envelope['codec'] == CODEC, 'unknown release registry codec')
    header = {key: envelope[key] for key in HEADER}
    need(all(matches(pattern, header[key]) for key, pattern in HEADER.items()), 'invalid release registry envelope')
    repository = envelope['repository']
    prefix = f"{header['accountId']}.dkr.ecr.{header['region']}.amazonaws.com/"
    need(matches(re.escape(prefix) + r'[a-z0-9][a-z0-9._/-]*', repository) and repository.count('.amazonaws.com/') == 1,
         'invalid release registry envelope repository')
    tuples = envelope['records']
    need(isinstance(tuples, list) and bool(tuples), 'invalid release registry envelope records')
    records = []
    for values in tuples:
        need(isinstance(values, list) and len(values) == len(ELEMENTS), 'invalid release registry record tuple')
        for value, (pattern, nullable) in zip(values, ELEMENTS):
            # Strings only (numbers for versions are refused), null only where the legacy field may be null.
            need(value is None and nullable or matches(pattern, value), 'invalid release registry record tuple')
        ami, recipe, lower, previous, agent, lifecycle, preparation, recovery, template_version, created = values
        record = {'schemaVersion': 1, **{k: header[k] for k in ('accountId', 'region', 'namespace')},
                  'amiId': 'ami-' + ami, 'recipeVersion': recipe,
                  'lowerImageDigest': 'sha256:' + lower, 'lowerImageRef': repository + '@sha256:' + lower,
                  'previousLowerImageDigest': None if previous is None else 'sha256:' + previous,
                  'previousLowerImageRef': None if previous is None else repository + '@sha256:' + previous,
                  'agentCommit': agent}
        for (key, suffix), version in zip(MACHINES, (lifecycle, preparation, recovery)):
            record[key] = None if version is None else _machine(header, suffix) + version
        record.update(launchTemplateId=header['launchTemplateId'], launchTemplateVersion=template_version, createdAt=created)
        need(tuple(record) == RECORD_KEYS, 'invalid release registry record tuple')
        records.append(record)
    return records


def encode(records):
    """Legacy list -> envelope. Lossless or refused: no normalisation of order, keys, types or values."""
    lossless = 'release registry is not losslessly representable in ' + CODEC
    try:
        envelope = _build(records)
        decoded = _expand(envelope)
    except ValueError:
        raise ValueError(lossless) from None
    # Lossless check: the decoded envelope must reproduce the input list byte for byte (ASCII only).
    need(compact_json(records).isascii() and compact_json(decoded) == compact_json(records), lossless)
    return envelope


def decode(envelope):
    """Envelope -> legacy list. One canonical form or refused."""
    records = _expand(envelope)
    # Canonical check: re-encoding the decoded list must reproduce the envelope byte for byte.
    need(compact_json(_build(records)) == compact_json(envelope), 'release registry envelope is not canonical ' + CODEC)
    return records
