#!/usr/bin/env python3
"""Fetch the environment's JSON using the EC2 role; emit key names only.

Usage: render-env.py [staging|production [--output-dir DIR]]; no argument means staging. --output-dir writes
app.env and cron.env into an existing absolute directory (not a symlink) instead of the environment's /etc directory.
"""
import base64
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

SECRET_ID = "ezil-os/billing-staging/app"
# Environment -> (secret id, root-only env directory). Staging is the original pair.
ENVIRONMENTS = {
    "staging": (SECRET_ID, Path("/etc/ezil-os-staging")),
    "production": ("ezil-os/production/app", Path("/etc/ezil-os-production")),
}
# Production is pinned to the self-hosted API and the private Postgres listener
# (no proxy in production); staging must never carry either.
PRODUCTION_API_URL = "https://db.ezil.work"
PRODUCTION_DB_HOST = "10.63.20.252"
PRODUCTION_MARKERS = ("db.ezil.work", PRODUCTION_DB_HOST)
# Preview API, preview DB proxy and the staging hostname.
STAGING_MARKERS = ("13-203-99-168.sslip.io", "10.61.20.35", "os-staging.ezil.work")
# Any EZiL or sslip.io host whose name says staging/preview (ai-staging, api-desktop-staging,
# db-preview, ...) or any sslip.io host at all; production only uses named hosts.
STAGING_HOST = re.compile(r"[a-z0-9.-]*(?:staging|preview)[a-z0-9.-]*\.(?:ezil\.work|ezil\.org)|[a-z0-9.-]+\.sslip\.io",
                          re.IGNORECASE)
PRODUCTION_FUNDING_URL = "https://ai.ezil.work"
STAGING_FUNDING_URL = "https://ai-staging.ezil.work"
LIVE_STRIPE = ("pk_live_", "sk_live_", "rk_live_")
REQUIRED = frozenset("""
NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY SUPABASE_DATABASE_URL AUTH0_CLIENT_ID AUTH0_SECRET_ID
STRIPE_SECRET STRIPE_PUBLISHABLE_KEY STRIPE_WEBHOOK_SECRET CRON_SECRET
BILLING_USAGE_HMAC_SECRET
""".split())
OPTIONAL = frozenset("""
AWS_STANDALONE_REPO_OPEN_ENABLED
CLOUDFLARE_GUACAMOLE_WORKER_URL CLOUDFLARE_GUACAMOLE_HMAC_SECRET
BILLING_TAB_ENABLED PRICING_PAGE_ENABLED CHECKOUT_ENABLED BILLING_ENFORCEMENT
EZIL_AWS_COMPUTERS_ENABLED EZIL_AWS_CANARY_USER_IDS EZIL_AWS_CANARY_SINCE
EZIL_AWS_USER_MONTHLY_HOURS EZIL_AWS_GLOBAL_MONTHLY_HOURS
EZIL_AWS_USER_MONTHLY_EGRESS_GB EZIL_AWS_GLOBAL_MONTHLY_EGRESS_GB
EZIL_AWS_KILL_SWITCH EZIL_AWS_ENROLL_URL EZIL_AWS_WAKE_MODE EZIL_AWS_AUTO_REBASE EZIL_AWS_AUTO_REBASE_COMPUTER_IDS EZIL_AWS_RETAINED_REBASE_APPROVAL
EZIL_AWS_LIFECYCLE_USERDATA_NONCE EZIL_AWS_BROWSER_ZONE
EZIL_AWS_IDENTITY_CERTS EZIL_AWS_PLUS_PLAN_IDS EZIL_AWS_LIFECYCLE_DEPLOYMENTS
EZIL_AWS_LIFECYCLE_AUTHORITY_SECRET AWS_REGIONS AWS_MAX_RUNNING
BILLING_FUNDING_URL BILLING_FUNDING_HMAC_SECRET
EZIL_OS_FEEDBACK EZIL_OS_FEEDBACK_SCREENSHOTS FEEDBACK_PILOT_EMAILS FEEDBACK_ADMIN_EMAILS FEEDBACK_SMTP2GO_API_KEY
TELEMETRY_ADMIN_EMAILS
UNIVERSE_PROJECT_REPO_ORIGIN
EZIL_OS_ADMIN_ENTITLEMENT_SENDER_KEYS
EZIL_DELEGATED_COMPUTER_READS EZIL_DELEGATION_ISSUER EZIL_DELEGATION_AUDIENCE
EZIL_DELEGATION_PUBLIC_JWKS EZIL_DELEGATION_CLIENT_IDS
EZIL_DELEGATED_EDITOR_SESSIONS EZIL_EDITOR_BRIDGE EZIL_EDITOR_BRIDGE_CONTROLS
""".split())
# Delegated computer reads (app/src/server/api/delegation-core.ts): the receiver treats a missing or
# unsafe pin as "not configured" and anything but the exact gate value "enabled" as off, so the
# renderer refuses what the receiver would silently ignore. Off unless the gate is "enabled".
DELEGATION_GATE = "EZIL_DELEGATED_COMPUTER_READS"
STAGING_EDITOR_SWITCHES = ("EZIL_DELEGATED_EDITOR_SESSIONS", "EZIL_EDITOR_BRIDGE", "EZIL_EDITOR_BRIDGE_CONTROLS")
STAGING_ONBOARDING = "EZIL_DELEGATED_ONBOARDING"
STAGING_MCP_AUTH0_CLIENT = "EZIL_MCP_IDENTITY_BOOTSTRAP_AUTH0_CLIENT_ID"
STAGING_BROWSER_OBSERVE = "EZIL_DELEGATED_BROWSER_OBSERVE"
STAGING_BROWSER_OPEN = "EZIL_DELEGATED_BROWSER_OPEN_URL"
STAGING_BROWSER_CONTROL = "EZIL_DELEGATED_BROWSER_CONTROL"
LIFECYCLE_DEPLOYMENTS_KEY = "EZIL_AWS_LIFECYCLE_DEPLOYMENTS"
# Release registry at-rest codecs this renderer expands (deploy/aws/mum/REGISTRY-CODEC.md), staging only: production
# refuses an envelope. Only the secret's EZIL_AWS_LIFECYCLE_DEPLOYMENTS.<region>.releases may hold one; app.env always
# carries the exact legacy list, so the app is unchanged. Self-contained on purpose: the runtime bundle ships this
# file alone, without deploy/aws/mum.
RELEASE_REGISTRY_CODECS = ("release-registry/compact-1",)
# Docker Compose 2.40.3 `format: raw` refuses an env line of 65,536 bytes or more (newline excluded), so the longest
# EZIL_AWS_LIFECYCLE_DEPLOYMENTS value is 65,535 - len("EZIL_AWS_LIFECYCLE_DEPLOYMENTS=") = 65,504 bytes, in legacy and
# expanded form alike (below the app's own 65,536-byte parse limit). Every other app.env line has the same bound.
ENV_LINE_MAX_BYTES = 65535
LIFECYCLE_DEPLOYMENTS_MAX_BYTES = ENV_LINE_MAX_BYTES - len("EZIL_AWS_LIFECYCLE_DEPLOYMENTS=")
COMPACT_ENVELOPE_KEYS = ("codec", "accountId", "region", "namespace", "launchTemplateId", "repository", "records")
COMPACT_HEADER = {"accountId": re.compile(r"[0-9]{12}"), "region": re.compile(r"[a-z]{2}-[a-z]+-[0-9]"),
                  "namespace": re.compile(r"[a-z][a-z0-9]{0,20}"), "launchTemplateId": re.compile(r"lt-[0-9a-f]{17}")}
COMPACT_REPOSITORY_PATH = re.compile(r"[a-z0-9][a-z0-9._/-]*")
_POSITIVE = re.compile(r"[1-9][0-9]*")
_HEX64 = re.compile(r"[0-9a-f]{64}")
# The ten tuple elements in order: (pattern, null allowed).
COMPACT_RECORD = (
    (re.compile(r"[0-9a-f]{17}"), False),  # amiId without ami-
    (re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"), False),  # recipeVersion
    (_HEX64, False),  # lowerImageDigest without sha256:
    (_HEX64, True),  # previousLowerImageDigest without sha256:
    (re.compile(r"[0-9a-f]{40}"), False),  # agentCommit
    (_POSITIVE, False),  # lifecycle state machine version
    (_POSITIVE, True),  # rebase-preparation state machine version
    (_POSITIVE, True),  # recovery state machine version
    (re.compile(r"[1-9][0-9]{0,9}"), False),  # launchTemplateVersion
    (re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z"), False),  # createdAt
)
ASSIGNMENT_RECEIPT_KEY = "UNIVERSE_ASSIGNMENT_REPO_OPEN_SECRET"
ASSIGNMENT_PILOT_JOBS = "EZIL_ASSIGNMENT_ENROLLMENT_PILOT_JOB_IDS"
STAGING_BROWSER_ORIGINS = "EZIL_BROWSER_TEST_ALLOWED_ORIGINS"
# Universe Profile Builder first-party tools (app/src/server/universe-profile/presenter.ts): staging only, off by default.
STAGING_UNIVERSE_PROFILE = "EZIL_UNIVERSE_PROFILE_TOOLS"
STAGING_UNIVERSE_PRESENTER_JWKS = "EZIL_UNIVERSE_PRESENTER_JWKS"
STAGING_UNIVERSE_ID_AUDIENCE = "EZIL_UNIVERSE_ID_TOKEN_AUDIENCE"
STAGING_PREVIEW_TOKEN_V2 = "EZIL_PREVIEW_TOKEN_V2"
# The EZiL Browser app's tools (app/src/server/browser-tools/gate.ts): staging only, off by default, and then only for
# the listed computers, on the staging Worker with Universe staging approved. The receiver treats anything else as off.
STAGING_SHELL_BROWSER_TOOLS = "EZIL_SHELL_BROWSER_TOOLS"
STAGING_SHELL_BROWSER_TOOLS_COMPUTERS = "EZIL_SHELL_BROWSER_TOOLS_COMPUTERS"
COMPUTER_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# "Open Claude Code with EZiL" (app/src/server/lib/compute/claude-panel-models.ts): staging only, off unless both
# are set, and then exactly the documented staging pair, which the stage Worker's PANEL_INTENT_*_MODELS must offer.
STAGING_CLAUDE_PANEL_MODELS = {"EZIL_CLAUDE_PANEL_FOREGROUND_MODEL": "claude-sonnet-5-5",
                               "EZIL_CLAUDE_PANEL_SMALL_MODEL": "claude-haiku-5-5"}
# One owner's retained AWS computer may reopen under the operations pause (app aws-stage-retained-boot.ts): staging
# only, exactly {"schemaVersion":1,"ownerUserId":UUID,"computerId":UUID}, and only beside the staging enroll URL.
STAGING_RETAINED_BOOT = "EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE"
STAGING_ENROLL_URL = "https://os-staging.ezil.work/api/compute/aws/enroll"
LOWER_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# One owner's first-party Settings Update / Code open may run the automatic image update under the operations pause
# (app aws-owner-update-permit.ts): staging only, beside the staging enroll URL, and exactly the app's strict shape.
STAGING_OWNER_UPDATE_PERMIT = "EZIL_AWS_OWNER_UPDATE_PERMIT"
OWNER_UPDATE_PERMIT_KEYS = frozenset(("schemaVersion", "computerId", "ownerUserId", "sourceGeneration", "sourceLeaseEpoch",
                                      "sourceFenceToken", "sourceLowerDigest", "targetManifestSha256", "expiresAt"))
# OAuth consent for EZiL Chat (app/src/server/auth/oauth-consent.ts readConsentConfig): staging only, off by
# default. The receiver treats anything but the exact triple as off, so the renderer refuses partial or loose values.
STAGING_OAUTH_CONSENT = ("EZIL_OAUTH_CONSENT_ENABLED", "EZIL_OAUTH_CONSENT_CLIENT_ID", "EZIL_OAUTH_CONSENT_REDIRECT_URI")
CHAT_OAUTH_CALLBACK = "https://chat.ezil.work/auth/callback"
OAUTH_CLIENT_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
# QA-only password sign-in into that consent (app/src/server/auth/qa-password-consent.ts readQaSignInConfig): staging
# only, off by default. The receiver treats anything but the exact flag, exactly two distinct <uuid>=<email> pairs
# (the same lower-case UUID and address patterns), the exact consent triple and the pinned preview issuer as off, so the
# renderer refuses partial or loose values, and production does not know the keys.
STAGING_QA_PASSWORD_SIGNIN = ("EZIL_QA_PASSWORD_SIGNIN", "EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS")
QA_PREVIEW_ISSUER = "https://13-203-99-168.sslip.io"
QA_ACCOUNT_EMAIL = re.compile(r"[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+")
# Staging public profile: public inputs this sealed renderer carries (deploy.sh's install-verified runtime tar) instead
# of the app secret, which the AWS release registry has filled. Off unless the staging secret sets the gate to exactly
# "enabled" (the whole profile) or "jwks" (only the two public JWKS); production refuses the gate. Any other value is
# refused. Public material only: both JWKS pass the same public-member checks as their
# secret copies, and the Claude pair is the documented staging pair. A secret copy of one of these keys must be
# byte-identical (the migration keeps both for a while); a different one is refused. The pin covers the exact bytes.
STAGING_PUBLIC_PROFILE_GATE = "EZIL_STAGING_PUBLIC_PROFILE"
STAGING_PUBLIC_PROFILE = {
    **STAGING_CLAUDE_PANEL_MODELS,
    "EZIL_DELEGATION_PUBLIC_JWKS": "{\"keys\":[{\"alg\":\"ES256\",\"crv\":\"P-256\",\"kid\":\"stage-discovery-20261120-d0eaaea81ad76c2d\",\"kty\":\"EC\",\"use\":\"sig\",\"x\":\"EmupjZsh_lLszGBK9GoCcWXajcMXH0HLzJTU5X_JpiI\",\"y\":\"XcHuWBWSj8uTViJjNR8Jko0CllQpvPOcwLTMcLO9ei4\"}]}",
    "EZIL_UNIVERSE_PRESENTER_JWKS": "{\"keys\":[{\"kty\":\"EC\",\"crv\":\"P-256\",\"alg\":\"ES256\",\"use\":\"sig\",\"kid\":\"universe-staging-profile-os-20261129\",\"x\":\"DPhALbL7Ekexf_96ajeGGCbCIBFuVcLcElpusUn4ZOo\",\"y\":\"qwSqg6VJhMM3BTijGDYmhsdi0SUWwlgYf8MUAb5QqRo\"}]}",
}
STAGING_PUBLIC_PROFILE_SHA256 = "8fb55090f40dc7aff07e22416287b827c0729b1e2215c37dce9f6a0eb2963988"
# Gate value -> the pinned profile's keys it renders. "enabled" is the whole profile, as before; "jwks" carries only
# the two public JWKS, so it compacts the secret without adding anything (no Claude pair) to the rendered app env.
STAGING_PUBLIC_PROFILE_JWKS = ("EZIL_DELEGATION_PUBLIC_JWKS", "EZIL_UNIVERSE_PRESENTER_JWKS")
STAGING_PUBLIC_PROFILE_VARIANTS = {"enabled": tuple(STAGING_PUBLIC_PROFILE), "jwks": STAGING_PUBLIC_PROFILE_JWKS}
BROWSER_LOCAL_CONTROL_PORTS = frozenset((3000, 3002, 4243, 8080, 8181, 8443, 9090, 9222, 9223))
DELEGATION_PINS = ("EZIL_DELEGATION_ISSUER", "EZIL_DELEGATION_AUDIENCE",
                   "EZIL_DELEGATION_PUBLIC_JWKS", "EZIL_DELEGATION_CLIENT_IDS")
# Caddy serves exactly these two names for production OS; the audience is the origin the MCP signs.
PRODUCTION_OS_ORIGINS = ("https://os.ezil.work", "https://os-prod.ezil.work")
BARE_HTTPS_ORIGIN = re.compile(
    r"https://(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::([1-9][0-9]{0,4}))?")
JWK_MEMBERS = frozenset(("kty", "crv", "x", "y", "kid", "alg", "use"))
MAX_PINNED_KEYS = 3
P256_P = 2**256 - 2**224 + 2**192 + 2**96 - 1
P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b
# Exactly the two region-derived names used by aws-config.ts / aws-clients.ts.
REGIONAL = re.compile(
    r"EZIL_AWS_(?:MAX_RUNNING|APP_CALLER_ROLE_ARN)_"
    r"[A-Z]{2}_(?:NORTH|SOUTH|EAST|WEST|CENTRAL|NORTHEAST|SOUTHEAST|NORTHWEST|SOUTHWEST)_[1-9]"
)


class RenderError(Exception):
    pass


def staging_public_profile_digest(profile=None):
    profile = STAGING_PUBLIC_PROFILE if profile is None else profile
    return hashlib.sha256(json.dumps(profile, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def with_staging_public_profile(values, environment):
    """The secret's values plus the pinned public profile's keys for the staging gate's variant ("enabled" or "jwks")."""
    if STAGING_PUBLIC_PROFILE_GATE not in values:
        return values
    # The refusal text is unchanged from the enabled-only renderer, so every input it refused reads the same.
    if environment != "staging" or values[STAGING_PUBLIC_PROFILE_GATE] not in STAGING_PUBLIC_PROFILE_VARIANTS:
        raise RenderError("The public profile is staging-only and its gate must be exactly enabled")
    if staging_public_profile_digest() != STAGING_PUBLIC_PROFILE_SHA256:
        raise RenderError("The public profile does not match its pin")
    carried = {key: STAGING_PUBLIC_PROFILE[key] for key in STAGING_PUBLIC_PROFILE_VARIANTS[values[STAGING_PUBLIC_PROFILE_GATE]]}
    if any(key in values and values[key] != value for key, value in carried.items()):
        raise RenderError("The secret and the public profile disagree")
    return {**carried, **{k: v for k, v in values.items() if k != STAGING_PUBLIC_PROFILE_GATE}}


def staging_public_profile_migrate(values, variant="enabled"):
    """The staging secret's next value: the variant's profile keys leave it (only if byte-identical) and the gate turns on."""
    if variant not in STAGING_PUBLIC_PROFILE_VARIANTS:
        raise RenderError("Unknown public profile variant")
    if STAGING_PUBLIC_PROFILE_GATE in values:
        raise RenderError("The public profile is already enabled")
    carried = STAGING_PUBLIC_PROFILE_VARIANTS[variant]
    moved = [key for key in carried if key in values]
    if any(values[key] != STAGING_PUBLIC_PROFILE[key] for key in moved):
        raise RenderError("The secret and the public profile disagree")
    result = {k: v for k, v in values.items() if k not in carried}
    result[STAGING_PUBLIC_PROFILE_GATE] = variant
    validate(result, "staging")
    return result


def staging_public_profile_restore(values, keys=STAGING_PUBLIC_PROFILE_JWKS):
    """The inverse: the gate leaves and the named profile keys return with the profile's exact bytes."""
    if values.get(STAGING_PUBLIC_PROFILE_GATE) not in STAGING_PUBLIC_PROFILE_VARIANTS:
        raise RenderError("The public profile is not enabled")
    if any(key not in STAGING_PUBLIC_PROFILE_VARIANTS[values[STAGING_PUBLIC_PROFILE_GATE]] for key in keys):
        raise RenderError("The public profile variant does not carry that key")
    validate(values, "staging")
    result = {k: v for k, v in values.items() if k != STAGING_PUBLIC_PROFILE_GATE}
    result.update({key: STAGING_PUBLIC_PROFILE[key] for key in keys})
    validate(result, "staging")
    return result


def expand_release_registry(envelope):
    """The exact legacy release list a release-registry/compact-1 envelope encodes, or RenderError (no value echoed).

    Strict: exact keys in order, exact codec, ten-element tuples, every pattern, and the one canonical form (the
    envelope must be byte-identical, as compact JSON, to the encoding of what it decodes to). Representation only:
    the app still runs every record, ordering and capacity rule on the decoded list.
    """
    def refuse():
        raise RenderError("Invalid release registry envelope")

    if type(envelope) is not dict or list(envelope) != list(COMPACT_ENVELOPE_KEYS) \
            or envelope["codec"] != RELEASE_REGISTRY_CODECS[0]:
        refuse()
    if any(type(envelope[key]) is not str or not pattern.fullmatch(envelope[key]) for key, pattern in COMPACT_HEADER.items()):
        refuse()
    account, region, namespace, template = (envelope[key] for key in COMPACT_HEADER)
    repository, records = envelope["repository"], envelope["records"]
    host = account + ".dkr.ecr." + region + ".amazonaws.com/"
    if type(repository) is not str or not repository.startswith(host) or repository.count(".amazonaws.com/") != 1 \
            or not COMPACT_REPOSITORY_PATH.fullmatch(repository[len(host):]):
        refuse()
    if type(records) is not list or not records:
        refuse()
    machine = "arn:aws:states:" + region + ":" + account + ":stateMachine:ezil-" + namespace + "-"
    legacy = []
    for item in records:
        if type(item) is not list or len(item) != len(COMPACT_RECORD):
            refuse()
        for value, (pattern, nullable) in zip(item, COMPACT_RECORD):
            if not (value is None and nullable or type(value) is str and pattern.fullmatch(value)):
                refuse()
        ami, recipe, lower, previous, agent, lifecycle, preparation, recovery, template_version, created = item
        lower = "sha256:" + lower
        previous = None if previous is None else "sha256:" + previous
        legacy.append({
            "schemaVersion": 1, "accountId": account, "region": region, "namespace": namespace,
            "amiId": "ami-" + ami, "recipeVersion": recipe,
            "lowerImageDigest": lower, "lowerImageRef": repository + "@" + lower,
            "previousLowerImageDigest": previous,
            "previousLowerImageRef": None if previous is None else repository + "@" + previous,
            "agentCommit": agent,
            "stateMachineVersionArn": machine + "lifecycle:" + lifecycle,
            "preparationStateMachineVersionArn": None if preparation is None else machine + "rebase-preparation:" + preparation,
            "recoveryStateMachineVersionArn": None if recovery is None else machine + "recovery:" + recovery,
            "launchTemplateId": template, "launchTemplateVersion": template_version, "createdAt": created,
        })
    # One canonical form, as the spec defines it: re-encode the decoded list and compare compact JSON.
    tuples = [[r["amiId"][len("ami-"):], r["recipeVersion"], r["lowerImageDigest"][len("sha256:"):],
               None if r["previousLowerImageDigest"] is None else r["previousLowerImageDigest"][len("sha256:"):],
               r["agentCommit"]] + [None if r[key] is None else r[key].rsplit(":", 1)[1] for key in
                                    ("stateMachineVersionArn", "preparationStateMachineVersionArn", "recoveryStateMachineVersionArn")]
              + [r["launchTemplateVersion"], r["createdAt"]] for r in legacy]
    again = {"codec": RELEASE_REGISTRY_CODECS[0], "accountId": account, "region": region, "namespace": namespace,
             "launchTemplateId": template, "repository": repository, "records": tuples}
    if json.dumps(again, separators=(",", ":")) != json.dumps(envelope, separators=(",", ":")):
        refuse()
    return legacy


def expand_lifecycle_deployments(deployments):
    """The map with each <region>.releases envelope replaced in place (same key order) by its exact legacy list.

    None when nothing is encoded, so a legacy map is never rebuilt and keeps its exact rendered bytes. A releases
    object is always an envelope attempt (the app accepts only a list there), so an invalid one is refused here.
    """
    if type(deployments) is not dict:
        return None
    expanded, changed = {}, False
    for region, deployment in deployments.items():
        if type(deployment) is dict and type(deployment.get("releases")) is dict:
            deployment = {key: expand_release_registry(value) if key == "releases" else value
                          for key, value in deployment.items()}
            changed = True
        expanded[region] = deployment
    return expanded if changed else None


def utf8_length(text):
    try:
        return len(text.encode("utf-8"))
    except UnicodeEncodeError:
        raise RenderError("Value is not valid UTF-8 text") from None


def strict_json(raw):
    """The secret's JSON as the operator tooling reads it (rebase_manifest.loads): no duplicate keys, finite numbers."""
    def unique(pairs):
        result = {}
        for name, value in pairs:
            if name in result:
                raise RenderError("Duplicate JSON key refused")
            result[name] = value
        return result

    def non_finite(_):
        raise RenderError("Non-finite JSON number refused")

    def finite(text):
        value = float(text)
        if not math.isfinite(value):
            non_finite(text)
        return value

    return json.loads(raw, object_pairs_hook=unique, parse_constant=non_finite, parse_float=finite)


def holds_release_registry_envelope(deployments):
    """Whether any <region>.releases is an object, i.e. an envelope attempt (valid or not)."""
    return type(deployments) is dict and any(
        type(deployment) is dict and type(deployment.get("releases")) is dict for deployment in deployments.values())


def render_lifecycle_deployments(deployments, environment="staging"):
    """EZIL_AWS_LIFECYCLE_DEPLOYMENTS as the one-line string app.env carries; the app only ever sees legacy lists.

    An object renders as compact JSON (envelopes expanded first). A string is forwarded verbatim unless it parses
    to a map holding an envelope; then it renders exactly as the equivalent object form would. The codec is
    staging-only: production refuses any envelope, valid or not, before decoding it.
    """
    if isinstance(deployments, str):
        flawed = []

        def pairs(items):
            if len({name for name, _ in items}) != len(items):
                flawed.append(True)  # the app's parser refuses duplicate members
            return dict(items)

        def constant(_):
            flawed.append(True)  # and non-JSON numbers
            return None

        try:
            parsed = json.loads(deployments, object_pairs_hook=pairs, parse_constant=constant)
        except (ValueError, RecursionError):
            return deployments  # not JSON: forwarded as before; the app and the rendered-env guard refuse it
        if environment != "staging" and holds_release_registry_envelope(parsed):
            raise RenderError("compact release registry is staging-only")
        expanded = expand_lifecycle_deployments(parsed)
        if expanded is None:
            return deployments  # legacy string form: byte-for-byte unchanged
        if flawed:
            raise RenderError("Invalid lifecycle deployments JSON")
    elif isinstance(deployments, dict):
        if environment != "staging" and holds_release_registry_envelope(deployments):
            raise RenderError("compact release registry is staging-only")
        expanded = expand_lifecycle_deployments(deployments)
        if expanded is None:
            expanded = deployments
    else:
        return deployments
    try:
        return json.dumps(expanded, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        raise RenderError("Invalid lifecycle deployments JSON") from None


def validate(values, environment="staging"):
    if not isinstance(values, dict):
        raise RenderError("Expected a JSON object")
    values = with_staging_public_profile(values, environment)
    staging_keys = frozenset((
        STAGING_BROWSER_OBSERVE, STAGING_BROWSER_OPEN, STAGING_BROWSER_CONTROL, STAGING_BROWSER_ORIGINS,
        STAGING_PREVIEW_TOKEN_V2, STAGING_ONBOARDING, STAGING_MCP_AUTH0_CLIENT,
        STAGING_UNIVERSE_PROFILE, STAGING_UNIVERSE_PRESENTER_JWKS, STAGING_UNIVERSE_ID_AUDIENCE,
        ASSIGNMENT_RECEIPT_KEY, ASSIGNMENT_PILOT_JOBS, *STAGING_CLAUDE_PANEL_MODELS, *STAGING_OAUTH_CONSENT,
        *STAGING_QA_PASSWORD_SIGNIN, STAGING_SHELL_BROWSER_TOOLS, STAGING_SHELL_BROWSER_TOOLS_COMPUTERS, STAGING_RETAINED_BOOT,
        STAGING_OWNER_UPDATE_PERMIT,
    ))
    allowed = REQUIRED | OPTIONAL | (staging_keys if environment == "staging" else frozenset())
    if any(key not in allowed and not REGIONAL.fullmatch(key) for key in values):
        raise RenderError("Unknown key refused")
    if REQUIRED - values.keys():
        raise RenderError("Missing required key")
    if LIFECYCLE_DEPLOYMENTS_KEY in values:
        # Same position in the dict; an object or an envelope-bearing string becomes the legacy one-line JSON.
        encoded = render_lifecycle_deployments(values[LIFECYCLE_DEPLOYMENTS_KEY], environment)
        if isinstance(encoded, str) and utf8_length(encoded) > LIFECYCLE_DEPLOYMENTS_MAX_BYTES:
            raise RenderError("Lifecycle deployments exceed the Compose env line byte limit")
        if encoded is not values[LIFECYCLE_DEPLOYMENTS_KEY]:
            values = {**values, LIFECYCLE_DEPLOYMENTS_KEY: encoded}
    for value in values.values():
        if not isinstance(value, str) or not value or value != value.strip():
            raise RenderError("Expected nonempty strings without surrounding whitespace")
        if any(c in value for c in "\r\n\0"):
            raise RenderError("Newline or NUL refused")
    if any(utf8_length(f"{key}={value}") > ENV_LINE_MAX_BYTES for key, value in values.items()):
        raise RenderError("An app.env line exceeds the Compose env line byte limit")
    if ASSIGNMENT_RECEIPT_KEY in values or ASSIGNMENT_PILOT_JOBS in values:
        if (values.get("BILLING_FUNDING_URL") != STAGING_FUNDING_URL
                or values.get("UNIVERSE_PROJECT_REPO_ORIGIN") != "https://universe-staging.ezil.work"):
            raise RenderError("Assignment enrollment requires the canonical staging origins")
        if ASSIGNMENT_RECEIPT_KEY in values and len(values[ASSIGNMENT_RECEIPT_KEY]) < 32:
            raise RenderError("Assignment receipt signing requires at least 32 characters")
        if ASSIGNMENT_PILOT_JOBS in values:
            jobs = values[ASSIGNMENT_PILOT_JOBS].split(",")
            if (len(jobs) > 50 or len(set(jobs)) != len(jobs)
                    or any(not re.fullmatch(r"[1-9][0-9]{0,9}", job) for job in jobs)):
                raise RenderError("Assignment enrollment requires explicit staging job IDs")
    if len(values["CRON_SECRET"]) < 32:
        raise RenderError("CRON_SECRET requires at least 32 characters")
    bridge_approval = values.get("EZIL_AWS_RETAINED_REBASE_APPROVAL")
    if bridge_approval is not None:
        if environment != "staging":
            raise RenderError("Retained rebase approval is staging-only")
        if len(bridge_approval.encode("utf-8")) > 4096:
            raise RenderError("Retained rebase approval exceeds its byte limit")
    if STAGING_RETAINED_BOOT in values:
        validate_retained_boot(values, environment)
    if STAGING_OWNER_UPDATE_PERMIT in values:
        validate_owner_update_permit(values, environment)
    validate_delegation(values, environment)
    validate_staging_editor(values, environment)
    if STAGING_PREVIEW_TOKEN_V2 in values and (
        values[STAGING_PREVIEW_TOKEN_V2] != "1"
        or values.get("CLOUDFLARE_GUACAMOLE_WORKER_URL") != "https://api-desktop-staging.ezil.work"
    ):
        raise RenderError("Preview token v2 requires 1 and the canonical staging Worker URL")
    panel = {key: values[key] for key in STAGING_CLAUDE_PANEL_MODELS if key in values}
    if panel and panel != STAGING_CLAUDE_PANEL_MODELS:
        raise RenderError("Claude panel models must be both set to the documented staging pair")
    onboarding = values.get(STAGING_ONBOARDING)
    if onboarding not in (None, "enabled", "disabled"):
        raise RenderError("Onboarding must be exactly enabled or disabled")
    if onboarding == "enabled" and (
        not all(pin in values for pin in DELEGATION_PINS)
        or values["EZIL_DELEGATION_ISSUER"] != "https://connect-staging.ezil.work"
        or values["EZIL_DELEGATION_AUDIENCE"] != "https://os-staging.ezil.work"
    ):
        raise RenderError("Staging onboarding requires the canonical staging delegation origins and complete pins")
    mcp_auth0_client = values.get(STAGING_MCP_AUTH0_CLIENT)
    if mcp_auth0_client is not None and (
        onboarding != "enabled" or not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", mcp_auth0_client)
    ):
        raise RenderError("MCP identity bootstrap requires staging onboarding and one upstream Auth0 client ID")
    for key, feature in ((STAGING_BROWSER_OBSERVE, "Browser observation"), (STAGING_BROWSER_OPEN, "Browser navigation"),
                         (STAGING_BROWSER_CONTROL, "Browser control")):
        setting = values.get(key)
        if setting not in (None, "enabled", "disabled"):
            raise RenderError(f"{feature} must be exactly enabled or disabled")
        if setting == "enabled" and (
            any(pin not in values for pin in DELEGATION_PINS)
            or values["EZIL_DELEGATION_ISSUER"] != "https://connect-staging.ezil.work"
            or values["EZIL_DELEGATION_AUDIENCE"] != "https://os-staging.ezil.work"
            or values.get("CLOUDFLARE_GUACAMOLE_WORKER_URL", "").removesuffix("/") != "https://api-desktop-staging.ezil.work"
            or not values.get("CLOUDFLARE_GUACAMOLE_HMAC_SECRET")
        ):
            raise RenderError(f"{feature} requires the stage OS, Worker and complete delegation pins")
    universe = values.get(STAGING_UNIVERSE_PROFILE)
    if universe not in (None, "enabled", "disabled"):
        raise RenderError("Universe profile tools must be exactly enabled or disabled")
    universe_pins = [key for key in (STAGING_UNIVERSE_PRESENTER_JWKS, STAGING_UNIVERSE_ID_AUDIENCE) if key in values]
    if universe == "enabled" and (
        len(universe_pins) != 2 or values.get("EZIL_DELEGATION_AUDIENCE") != "https://os-staging.ezil.work"
    ):
        raise RenderError("Universe profile tools require the presenter JWKS, the Universe ID token audience and the staging OS")
    if universe_pins:
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", values.get(STAGING_UNIVERSE_ID_AUDIENCE, "")):
            raise RenderError("Universe ID token audience must be one Auth0 client ID")
        if STAGING_UNIVERSE_PRESENTER_JWKS in values:
            delegation_jwks(values[STAGING_UNIVERSE_PRESENTER_JWKS])
    consent = [values.get(key) for key in STAGING_OAUTH_CONSENT]
    if consent != [None, None, None] and (
        consent[0] != "true" or not OAUTH_CLIENT_UUID.fullmatch(consent[1] or "") or consent[2] != CHAT_OAUTH_CALLBACK
    ):
        raise RenderError("OAuth consent requires enabled true, one canonical client UUID and the exact Chat callback")
    qa_signin = [values.get(key) for key in STAGING_QA_PASSWORD_SIGNIN]
    if qa_signin != [None, None]:
        pairs = [entry.split("=") for entry in (qa_signin[1] or "").split(",")]
        if (qa_signin[0] != "enabled" or len(pairs) != 2
                or any(len(pair) != 2 or not OAUTH_CLIENT_UUID.fullmatch(pair[0]) or not QA_ACCOUNT_EMAIL.fullmatch(pair[1])
                       for pair in pairs)
                or len({pair[0] for pair in pairs}) != 2 or len({pair[1] for pair in pairs}) != 2):
            raise RenderError("QA password sign-in requires enabled and exactly two distinct lowercase UUID=email pairs")
        if consent[0] is None or values["NEXT_PUBLIC_SUPABASE_URL"] != QA_PREVIEW_ISSUER:
            raise RenderError("QA password sign-in requires OAuth consent and the preview issuer")
    origins = values.get(STAGING_BROWSER_ORIGINS)
    if origins is not None or values.get(STAGING_BROWSER_OPEN) == "enabled":
        entries = [value for value in re.split(r"[\s,]+", origins or "") if value]
        if not entries or len(entries) > 20 or any(not browser_test_origin(entry) for entry in entries):
            raise RenderError("Browser navigation requires a bounded list of approved project origins")
    tools = values.get(STAGING_SHELL_BROWSER_TOOLS)
    if tools not in (None, "enabled", "disabled"):
        raise RenderError("Browser tools must be exactly enabled or disabled")
    computers = values.get(STAGING_SHELL_BROWSER_TOOLS_COMPUTERS)
    if computers is not None:
        entries = computers.split(",")
        if len(entries) > 10 or len(set(entries)) != len(entries) or any(not COMPUTER_ID.fullmatch(entry) for entry in entries):
            raise RenderError("Browser tools computers must be at most 10 distinct lowercase computer IDs")
    if tools == "enabled" and (
        computers is None
        or values.get("CLOUDFLARE_GUACAMOLE_WORKER_URL", "").removesuffix("/") != "https://api-desktop-staging.ezil.work"
        or not values.get("CLOUDFLARE_GUACAMOLE_HMAC_SECRET")
        or "https://universe-staging.ezil.work" not in re.split(r"[\s,]+", origins or "")
    ):
        raise RenderError("Browser tools require the listed computers, the stage Worker and the Universe staging origin")
    if environment == "production":
        validate_production(values)
    elif any(marker in value for value in values.values() for marker in PRODUCTION_MARKERS):
        raise RenderError("Staging refuses production API or database values")
    elif any(value.startswith(LIVE_STRIPE) for value in values.values()):
        raise RenderError("Staging refuses Stripe live-mode keys")
    elif "BILLING_FUNDING_URL" in values and values["BILLING_FUNDING_URL"] != STAGING_FUNDING_URL:
        raise RenderError("Staging BILLING_FUNDING_URL must be https://ai-staging.ezil.work")
    return values


def bare_https_origin(value):
    """Mirror bareHttpsOrigin(): https, lowercase host, optional non-default port, nothing else."""
    match = BARE_HTTPS_ORIGIN.fullmatch(value)
    return bool(match) and (match.group(1) is None or 0 < int(match.group(1)) < 65536 and match.group(1) != "443")


def browser_test_origin(value):
    if bare_https_origin(value):
        host = urlsplit(value).hostname
        return bool(host and "." in host and not host.endswith(".localhost") and not re.fullmatch(r"[0-9.]+", host))
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})", value)
    if not match:
        return False
    port = int(match.group(1))
    return 1024 <= port <= 65535 and port not in BROWSER_LOCAL_CONTROL_PORTS


def public_key_member(value):
    """A canonical unpadded base64url string of exactly 32 bytes, as an integer."""
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        raise RenderError("Delegation JWKS coordinates must be canonical base64url of 32 bytes")
    raw = base64.urlsafe_b64decode(value + "=")
    if base64.urlsafe_b64encode(raw).rstrip(b"=").decode() != value:
        raise RenderError("Delegation JWKS coordinates must be canonical base64url of 32 bytes")
    return int.from_bytes(raw, "big")


def delegation_jwks(raw):
    def no_duplicates(pairs):
        names = [name for name, _ in pairs]
        if len(set(names)) != len(names):
            raise RenderError("Delegation JWKS refuses duplicate members")
        return dict(pairs)

    def no_constant(_):
        raise RenderError("Delegation JWKS refuses non-JSON numbers")

    try:
        jwks = json.loads(raw, object_pairs_hook=no_duplicates, parse_constant=no_constant)
    except (ValueError, RecursionError):
        raise RenderError("EZIL_DELEGATION_PUBLIC_JWKS must be JSON")
    keys = jwks.get("keys") if isinstance(jwks, dict) and set(jwks) == {"keys"} else None
    if not isinstance(keys, list) or not 1 <= len(keys) <= MAX_PINNED_KEYS:
        raise RenderError('EZIL_DELEGATION_PUBLIC_JWKS must be {"keys":[1 to 3 keys]}')
    kids = set()
    for jwk in keys:
        # Public members only: a private member (`d`) means a secret was pasted into a public slot.
        if not isinstance(jwk, dict) or not set(jwk) <= JWK_MEMBERS:
            raise RenderError("Delegation JWKS accepts public key members only")
        if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256" or jwk.get("alg", "ES256") != "ES256" \
                or jwk.get("use", "sig") != "sig":
            raise RenderError("Delegation JWKS keys must be ES256 P-256 signing keys")
        kid = jwk.get("kid")
        if not isinstance(kid, str) or not 1 <= len(kid) <= 128 or kid in kids:
            raise RenderError("Delegation JWKS needs unique kid values of 1 to 128 characters")
        kids.add(kid)
        x, y = public_key_member(jwk.get("x")), public_key_member(jwk.get("y"))
        if x >= P256_P or y >= P256_P or (y * y - (x ** 3 - 3 * x + P256_B)) % P256_P:
            raise RenderError("Delegation JWKS point is not on P-256")


def validate_delegation(values, environment):
    """All-or-nothing, strict, public-only; the gate defaults to off and never turns on by omission."""
    gate = values.get(DELEGATION_GATE)
    if gate not in (None, "enabled", "disabled"):
        raise RenderError(f"{DELEGATION_GATE} must be exactly enabled or disabled")
    present = [pin for pin in DELEGATION_PINS if pin in values]
    if len(present) not in (0, len(DELEGATION_PINS)) or gate == "enabled" and not present:
        raise RenderError("Delegation requires all four pins: issuer, audience, public JWKS and client IDs")
    if not present:
        return
    issuer, audience = values["EZIL_DELEGATION_ISSUER"], values["EZIL_DELEGATION_AUDIENCE"]
    if not bare_https_origin(issuer) or not bare_https_origin(audience) or issuer == audience:
        raise RenderError("Delegation issuer and audience must be different bare https origins")
    in_production = audience in PRODUCTION_OS_ORIGINS
    if environment == "production" and not in_production:
        raise RenderError("Production delegation audience must be a production OS origin")
    if environment != "production" and in_production:
        raise RenderError("Staging refuses a production delegation audience")
    clients = [client for client in re.split(r"[\s,]+", values["EZIL_DELEGATION_CLIENT_IDS"]) if client]
    if not clients or any(len(client) > 512 or client == "*" for client in clients):
        raise RenderError("Delegation client IDs must be explicit, non-empty and not a wildcard")
    delegation_jwks(values["EZIL_DELEGATION_PUBLIC_JWKS"])


def validate_retained_boot(values, environment):
    """Refuse what the app would silently ignore: the receiver treats anything else as no allowance."""
    if environment != "staging":
        raise RenderError("Retained boot allowance is staging-only")
    if values.get("EZIL_AWS_ENROLL_URL") != STAGING_ENROLL_URL:
        raise RenderError("Retained boot allowance requires the staging enroll URL")
    raw = values[STAGING_RETAINED_BOOT]

    def no_duplicates(pairs):
        names = [name for name, _ in pairs]
        if len(set(names)) != len(names):
            raise RenderError("Retained boot allowance refuses duplicate members")
        return dict(pairs)

    def no_constant(_):
        raise RenderError("Retained boot allowance refuses non-JSON numbers")

    try:
        if len(raw.encode("utf-8")) > 512:
            raise ValueError
        allowance = json.loads(raw, object_pairs_hook=no_duplicates, parse_constant=no_constant)
    except (ValueError, RecursionError):
        raise RenderError("Retained boot allowance must be bounded JSON") from None
    if (not isinstance(allowance, dict) or set(allowance) != {"schemaVersion", "ownerUserId", "computerId"}
            or type(allowance["schemaVersion"]) is not int or allowance["schemaVersion"] != 1
            or not all(isinstance(allowance[key], str) and LOWER_UUID.fullmatch(allowance[key])
                       for key in ("ownerUserId", "computerId"))):
        raise RenderError("Retained boot allowance must be schemaVersion 1 with one lowercase owner and computer UUID")


def validate_owner_update_permit(values, environment):
    """Refuse what the app would silently ignore: the receiver treats anything else as no permit."""
    if environment != "staging":
        raise RenderError("Owner update permit is staging-only")
    if values.get("EZIL_AWS_ENROLL_URL") != STAGING_ENROLL_URL:
        raise RenderError("Owner update permit requires the staging enroll URL")
    raw = values[STAGING_OWNER_UPDATE_PERMIT]

    def no_duplicates(pairs):
        names = [name for name, _ in pairs]
        if len(set(names)) != len(names):
            raise RenderError("Owner update permit refuses duplicate members")
        return dict(pairs)

    def no_constant(_):
        raise RenderError("Owner update permit refuses non-JSON numbers")

    try:
        if len(raw.encode("utf-8")) > 1024:
            raise ValueError
        permit = json.loads(raw, object_pairs_hook=no_duplicates, parse_constant=no_constant)
    except (ValueError, RecursionError):
        raise RenderError("Owner update permit must be bounded JSON") from None

    def counter(value):
        return type(value) is int and 1 <= value <= 2147483647

    def text(key, pattern):
        return isinstance(permit[key], str) and re.fullmatch(pattern, permit[key])

    if (not isinstance(permit, dict) or set(permit) != OWNER_UPDATE_PERMIT_KEYS
            or type(permit["schemaVersion"]) is not int or permit["schemaVersion"] != 1
            or not all(isinstance(permit[key], str) and LOWER_UUID.fullmatch(permit[key])
                       for key in ("computerId", "ownerUserId", "sourceFenceToken"))
            or not counter(permit["sourceGeneration"]) or not counter(permit["sourceLeaseEpoch"])
            or not text("sourceLowerDigest", r"sha256:[0-9a-f]{64}") or not text("targetManifestSha256", r"[0-9a-f]{64}")
            or not text("expiresAt", r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")):
        raise RenderError("Owner update permit must be schemaVersion 1 with one exact owner, computer, source and target")


def validate_staging_editor(values, environment):
    switches = tuple(values.get(key) for key in STAGING_EDITOR_SWITCHES)
    if switches == (None, None, None):
        return
    if environment != "staging":
        raise RenderError("Editor bridge switches are staging-only")
    if any(value not in (None, "enabled", "disabled") for value in switches):
        raise RenderError("Editor bridge switches must be exactly enabled or disabled")
    if "enabled" not in switches:
        return
    if switches[:2] != ("enabled", "enabled") or not all(pin in values for pin in DELEGATION_PINS):
        raise RenderError("Staging editor requires both base switches and all delegation pins")
    if (values["EZIL_DELEGATION_ISSUER"], values["EZIL_DELEGATION_AUDIENCE"]) != (
        "https://connect-staging.ezil.work", "https://os-staging.ezil.work"
    ):
        raise RenderError("Staging editor requires the canonical staging delegation origins")


def validate_production(values):
    """Pin production to its own API, private database and live Stripe; refuse staging values."""
    if any(marker in value for value in values.values() for marker in STAGING_MARKERS) \
            or any(STAGING_HOST.search(value) for value in values.values()):
        raise RenderError("Production refuses staging or preview values")
    if "BILLING_FUNDING_URL" in values and values["BILLING_FUNDING_URL"] != PRODUCTION_FUNDING_URL:
        raise RenderError("Production BILLING_FUNDING_URL must be https://ai.ezil.work")
    if values["NEXT_PUBLIC_SUPABASE_URL"] != PRODUCTION_API_URL:
        raise RenderError("Production NEXT_PUBLIC_SUPABASE_URL must be https://db.ezil.work")
    try:
        url = urlsplit(values["SUPABASE_DATABASE_URL"])
        pinned = (url.scheme in ("postgres", "postgresql") and url.hostname == PRODUCTION_DB_HOST
                  and url.port == 5432 and url.path not in ("", "/") and not url.fragment
                  and parse_qs(url.query, keep_blank_values=True) == {"sslmode": ["require"]})
    except ValueError:
        pinned = False
    if not pinned:
        raise RenderError("Production SUPABASE_DATABASE_URL must be postgres://ROLE:PASSWORD@10.63.20.252:5432/DB?sslmode=require")
    if not values["STRIPE_PUBLISHABLE_KEY"].startswith("pk_live_") \
            or not values["STRIPE_SECRET"].startswith(("sk_live_", "rk_live_")):
        raise RenderError("Production requires Stripe live-mode keys")


def fetch_secret(secret_id=SECRET_ID):
    # Deliberately exclude profiles, static credentials and container providers.
    # Empty config selectors prevent the CLI from reading credential files.
    environment = {
        "PATH": os.defpath + ":/usr/local/bin",
        "AWS_CONFIG_FILE": "/dev/null",
        "AWS_SHARED_CREDENTIALS_FILE": "/dev/null",
        "AWS_EC2_METADATA_DISABLED": "false",
    }
    result = subprocess.run(
        ["aws", "--region", "ap-south-1", "--no-cli-pager", "secretsmanager",
         "get-secret-value", "--secret-id", secret_id, "--output", "json"],
        env=environment, capture_output=True, text=True, check=False, timeout=60,
    )
    if result.returncode:
        raise RenderError("Secrets Manager read failed")
    return strict_json(json.loads(result.stdout)["SecretString"])


def atomic_write(path, content):
    fd, temporary = tempfile.mkstemp(prefix=".render-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            os.fchmod(output.fileno(), 0o600)
            os.fchown(output.fileno(), 0, 0)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def render(values, directory=Path("/etc/ezil-os-staging"), environment="staging"):
    values = validate(values, environment)  # Validate everything before changing either file.
    if os.geteuid() != 0:
        raise RenderError("Run as root on the staging host")
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(directory, 0o700)
    os.chown(directory, 0, 0)
    # Compose >=2.30 format: raw injects process.env directly. DO NOT escape $
    # here or source this file. A Next .env file would instead require \$;
    # this image contains no .env files and @next/env preserves process.env.
    atomic_write(directory / "app.env", "".join(f"{k}={values[k]}\n" for k in sorted(values)))
    # systemd EnvironmentFile double quotes: escape backslash and quote only.
    # No shell is involved and systemd does not expand $ in EnvironmentFile.
    cron = values["CRON_SECRET"].replace("\\", "\\\\").replace('"', '\\"')
    atomic_write(directory / "cron.env", f'CRON_SECRET="{cron}"\n')
    print("\n".join(sorted(values)))


def output_directory(raw):
    """--output-dir: an existing absolute directory, itself not a symlink (render() then makes it 0700 root)."""
    path = Path(raw)
    try:
        real = path.is_absolute() and stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        real = False
    if not real:
        raise RenderError("--output-dir must be an existing absolute directory")
    return path


def main(argv=()):
    try:
        argv = list(argv)
        if len(argv) not in (0, 1, 3) or (argv and argv[0] not in ENVIRONMENTS) \
                or (len(argv) == 3 and argv[1] != "--output-dir"):
            raise RenderError("Usage: render-env.py [staging|production [--output-dir DIR]]")
        environment = argv[0] if argv else "staging"
        secret_id, directory = ENVIRONMENTS[environment]
        if len(argv) == 3:
            directory = output_directory(argv[2])
        if os.geteuid() != 0:
            raise RenderError("Run as root on the staging host")
        render(fetch_secret(secret_id), directory, environment)
    except Exception:
        # Never echo AWS stderr, JSON parser context, values, or tracebacks.
        print("Environment rendering failed; check JSON keys, values, IAM and connectivity.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
