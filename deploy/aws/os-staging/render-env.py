#!/usr/bin/env python3
"""Fetch the environment's JSON using the EC2 role; emit key names only.

Usage: render-env.py [staging|production]; no argument means staging.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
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
# OAuth consent for EZiL Chat (app/src/server/auth/oauth-consent.ts readConsentConfig): staging only, off by
# default. The receiver treats anything but the exact triple as off, so the renderer refuses partial or loose values.
STAGING_OAUTH_CONSENT = ("EZIL_OAUTH_CONSENT_ENABLED", "EZIL_OAUTH_CONSENT_CLIENT_ID", "EZIL_OAUTH_CONSENT_REDIRECT_URI")
CHAT_OAUTH_CALLBACK = "https://chat.ezil.work/auth/callback"
OAUTH_CLIENT_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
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


def validate(values, environment="staging"):
    if not isinstance(values, dict):
        raise RenderError("Expected a JSON object")
    values = with_staging_public_profile(values, environment)
    staging_keys = frozenset((
        STAGING_BROWSER_OBSERVE, STAGING_BROWSER_OPEN, STAGING_BROWSER_CONTROL, STAGING_BROWSER_ORIGINS,
        STAGING_PREVIEW_TOKEN_V2, STAGING_ONBOARDING, STAGING_MCP_AUTH0_CLIENT,
        STAGING_UNIVERSE_PROFILE, STAGING_UNIVERSE_PRESENTER_JWKS, STAGING_UNIVERSE_ID_AUDIENCE,
        ASSIGNMENT_RECEIPT_KEY, ASSIGNMENT_PILOT_JOBS, *STAGING_CLAUDE_PANEL_MODELS, *STAGING_OAUTH_CONSENT,
        STAGING_SHELL_BROWSER_TOOLS, STAGING_SHELL_BROWSER_TOOLS_COMPUTERS, STAGING_RETAINED_BOOT,
    ))
    allowed = REQUIRED | OPTIONAL | (staging_keys if environment == "staging" else frozenset())
    if any(key not in allowed and not REGIONAL.fullmatch(key) for key in values):
        raise RenderError("Unknown key refused")
    if REQUIRED - values.keys():
        raise RenderError("Missing required key")
    deployments = values.get(LIFECYCLE_DEPLOYMENTS_KEY)
    if isinstance(deployments, dict):
        try:
            encoded = json.dumps(deployments, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError, RecursionError):
            raise RenderError("Invalid lifecycle deployments JSON") from None
        values = {**values, LIFECYCLE_DEPLOYMENTS_KEY: encoded}
    for value in values.values():
        if not isinstance(value, str) or not value or value != value.strip():
            raise RenderError("Expected nonempty strings without surrounding whitespace")
        if any(c in value for c in "\r\n\0"):
            raise RenderError("Newline or NUL refused")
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
    return json.loads(json.loads(result.stdout)["SecretString"])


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


def main(argv=()):
    try:
        if len(argv) > 1 or (argv and argv[0] not in ENVIRONMENTS):
            raise RenderError("Usage: render-env.py [staging|production]")
        environment = argv[0] if argv else "staging"
        secret_id, directory = ENVIRONMENTS[environment]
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
