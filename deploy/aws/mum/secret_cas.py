"""Provider-side conditional commit of one app-secret version (staging registry format change only).

PutSecretValue without VersionStages moves AWSCURRENT unconditionally, so a prior VersionId read cannot stop it
from overwriting an outside writer. Instead the candidate is created NON-current under a private label with a
deterministic ClientRequestToken, read back, and then AWSCURRENT is moved with UpdateSecretVersionStage
(MoveToVersionId=candidate, RemoveFromVersionId=the exact prior AWSCURRENT). Secrets Manager documents that this
call fails when the label is attached to a different version, so a stale writer never becomes current.

The aws callable is json-tool's secret_aws under the shared app-secret flock: it returns parsed JSON and raises
ValueError without AWS details. Outcomes are therefore decided from provider state read back, never from error
text. No secret value is printed; only VersionIds, label names and SHA-256 digests leave this module.

Calls: GetSecretValue, DescribeSecret, PutSecretValue, UpdateSecretVersionStage on the one app secret. Only
AWSCURRENT (with its automatic AWSPREVIOUS) and this module's own label on its own candidate are ever moved.
"""
import hashlib
import json

# Private, bounded staging label: one fixed name, at most one version carries it, never AWSPENDING (rotation).
LABEL = "EZIL-REGISTRY-CANDIDATE"
CURRENT, PREVIOUS = "AWSCURRENT", "AWSPREVIOUS"
DOMAIN = b"ezil-registry-cas/1\0"


def need(ok, message):
    if not ok:
        raise ValueError(message)


def candidate_token(prior_version_id, secret_string):
    """Deterministic UUID-shaped ClientRequestToken bound to the exact prior version and candidate bytes."""
    need(isinstance(prior_version_id, str) and 32 <= len(prior_version_id) <= 64, "invalid prior secret version")
    content = hashlib.sha256(secret_string.encode("utf-8")).digest()
    h = hashlib.sha256(DOMAIN + prior_version_id.encode("ascii") + b"\0" + content).hexdigest()[:32]
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"


def committed_by_protocol(current, previous_version_id):
    """Independent readback: AWSCURRENT is exactly the candidate this protocol derives from AWSPREVIOUS."""
    return current.get("VersionId") == candidate_token(previous_version_id, current["SecretString"])


def _current(aws, secret_id):
    return aws(["get-secret-value", "--secret-id", secret_id, "--output", "json"])


def _require_label_free(aws, secret_id, token):
    """PutSecretValue with VersionStages MOVES a label from whichever version holds it. Never alter a label this
    protocol did not put on this exact candidate: refuse before writing if any other version carries it."""
    stages = aws(["describe-secret", "--secret-id", secret_id, "--output", "json"]).get("VersionIdsToStages")
    need(isinstance(stages, dict), "secret version stages unreadable")
    holders = [version for version, labels in stages.items() if LABEL in labels]
    need(holders in ([], [token]), "private staging label is attached to another secret version; inspect it, no label was changed")


def _stages(aws, secret_id, version_id):
    # GetSecretValue (already granted) instead of ListSecretVersionIds: no new read permission.
    try:
        return set(aws(["get-secret-value", "--secret-id", secret_id, "--version-id", version_id, "--output", "json"])
                   .get("VersionStages", []))
    except ValueError:
        return set()


def release_label(aws, secret_id, version_id):
    """Remove the private label only from the version that carries it; never touches AWSCURRENT/AWSPREVIOUS.

    Returns 'absent', 'released' or 'left'. A left label is inert: no reader selects it, the version is not
    current, and the next candidate PutSecretValue moves the label automatically.
    """
    if LABEL not in _stages(aws, secret_id, version_id):
        return "absent"
    try:
        aws(["update-secret-version-stage", "--secret-id", secret_id, "--version-stage", LABEL,
             "--remove-from-version-id", version_id, "--output", "json"])
    except ValueError:
        return "left"
    return "released" if LABEL not in _stages(aws, secret_id, version_id) else "left"


def conditional_put(aws, secret_id, prior, secret_string):
    """Commit secret_string iff AWSCURRENT is still exactly prior['VersionId']; safe to rerun after any failure.

    Returns {'versionId', 'previousVersionId', 'outcome', 'label'}; outcome is 'committed' or 'already-committed'.
    """
    prior_id = prior["VersionId"]
    token = candidate_token(prior_id, secret_string)
    need(token != prior_id, "candidate equals the prior version")
    current = _current(aws, secret_id)
    if current["VersionId"] == token:
        # A previous run committed and lost its response: prove it from provider state, then only tidy up.
        need(current["SecretString"] == secret_string, "secret verification failed")
        need(_current_previous(aws, secret_id) == prior_id, "committed candidate has an unexpected predecessor")
        return {"versionId": token, "previousVersionId": prior_id, "outcome": "already-committed",
                "label": release_label(aws, secret_id, token)}
    if current["VersionId"] != prior_id:
        release_label(aws, secret_id, token)  # an earlier attempt's candidate from this prior, if any
        raise ValueError("secret changed before conditional commit; outside write preserved")
    _require_label_free(aws, secret_id, token)
    request ={"SecretId": secret_id, "SecretString": secret_string, "ClientRequestToken": token, "VersionStages": [LABEL]}
    # Idempotent: an existing version with this token and identical bytes is a no-op; different bytes fail.
    created = aws(["put-secret-value", "--cli-input-json", "file:///dev/stdin", "--output", "json"], json.dumps(request))
    need(created.get("VersionId") == token, "candidate version identity mismatch")
    staged = aws(["get-secret-value", "--secret-id", secret_id, "--version-id", token, "--output", "json"])
    need(staged["VersionId"] == token and staged["SecretString"] == secret_string, "candidate readback mismatch")
    need(CURRENT not in staged.get("VersionStages", []), "candidate became current before the conditional commit")
    try:
        aws(["update-secret-version-stage", "--secret-id", secret_id, "--version-stage", CURRENT,
             "--move-to-version-id", token, "--remove-from-version-id", prior_id, "--output", "json"])
    except ValueError:
        after = _current(aws, secret_id)
        if after["VersionId"] != token:
            # Refused (stale prior, permission or transient): AWSCURRENT is not ours. Leave the outside state alone.
            release_label(aws, secret_id, token)
            need(after["VersionId"] == prior_id, "secret changed before conditional commit; outside write preserved")
            raise ValueError("conditional commit refused; AWSCURRENT unchanged") from None
    after = _current(aws, secret_id)
    need(after["VersionId"] == token and after["SecretString"] == secret_string, "secret verification failed")
    need(_current_previous(aws, secret_id) == prior_id, "AWSPREVIOUS is not the expected prior version")
    return {"versionId": token, "previousVersionId": prior_id, "outcome": "committed",
            "label": release_label(aws, secret_id, token)}


def conditional_restore(aws, secret_id, current, previous_id):
    """Move AWSCURRENT back to the exact previous version iff AWSCURRENT is still current['VersionId'].

    Rollback before any append: the original version itself (same VersionId, same bytes) becomes current again.
    Decided from provider state; a rerun after a lost response finds the original already current.
    """
    need(isinstance(previous_id, str) and previous_id != current["VersionId"], "invalid restore target")
    try:
        aws(["update-secret-version-stage", "--secret-id", secret_id, "--version-stage", CURRENT,
             "--move-to-version-id", previous_id, "--remove-from-version-id", current["VersionId"], "--output", "json"])
    except ValueError:
        pass
    after = _current(aws, secret_id)["VersionId"]
    need(after != current["VersionId"], "conditional restore refused; AWSCURRENT unchanged")
    need(after == previous_id, "secret changed before conditional restore; outside write preserved")
    # A stale read of the pre-compaction state also shows the original as AWSCURRENT: success additionally needs the
    # exact compact predecessor in AWSPREVIOUS, which only the completed move produces.
    need(_current_previous(aws, secret_id) == current["VersionId"], "conditional restore not proven; AWSPREVIOUS is not the compact version")
    return {"versionId": previous_id, "previousVersionId": current["VersionId"], "outcome": "restored"}


def _current_previous(aws, secret_id):
    previous = aws(["get-secret-value", "--secret-id", secret_id, "--version-stage", PREVIOUS, "--output", "json"])
    return previous["VersionId"]
