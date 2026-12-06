#!/usr/bin/env python3
"""Cross-repository staging lease backed by DynamoDB conditional writes.

Uses the instance role or GitHub OIDC credentials through the AWS CLI. Lease
expiry is checked in the write condition, so DynamoDB TTL cleanup is optional.

--scope keeps the original whole-environment leases unchanged. --resource holds
only named staging resources (docs/STAGING-RELEASE-LOCKS.md). Those holds live
inside the shared-staging item under the reserved UMBRELLA owner, which never
expires while any hold is live or expired-unreleased: original shared-staging
callers and resource holders exclude each other, while holders of different
resources run in parallel. Each acquisition has one TTL, no renewal, and a
generation token that assert, release, fence and reconcile check. Each
resource write is a compare-and-set on the item's random revision.
"""
import argparse
import json
import re
import secrets
import subprocess
import sys
import time

TABLE = "ezil-ci-staging"
REGION = "us-east-1"
SCOPE = "shared-staging"
# The staging job can run for 150 minutes, including the 90-minute acceptance
# step. Lease validity is independent of the shorter OIDC credential session.
MAX_LEASE_TTL_SECONDS = 10_800
# Resource holds cover mutation only; read-only acceptance runs unlocked and
# fences on generations. A hold that expires unreleased stays fenced until an
# operator reconciles it after its SSM/Worker operations are terminal, at least
# RECONCILE_AFTER seconds after expiry so runner clock skew cannot cut it short.
MAX_RESOURCE_TTL = 3_600
RECONCILE_AFTER = 300
# Longer than the 200 characters every version of this CLI allows an owner, so
# no caller, old or new, can claim the umbrella through `owner = :owner`.
UMBRELLA = "staging-resource-holds:" + "reserved-" * 20
FOREVER = 4_102_444_800  # 2100-01-01
CONFLICT = 3
FREE = {"owner": "", "generation": "", "expires_at": 0}
# Same-resource scopes (docs/staging-lock/LEGACY-CALLER-INVENTORY.md). A release
# acquires every resource it mutates at once.
RESOURCES = {
    "chat-app-host": "EZiL Chat staging app host stack, its image archive release files, staging image tags "
                     "and staging secrets",
    "connect-worker": "Cloudflare Worker ezil-mcp-staging (connect-staging.ezil.work), its staging KV and secrets",
    "os-worker": "Cloudflare Worker ezil-os-worker-staging and its container application",
    "os-vercel-preview": "Vercel staging alias ezil-os-staging.vercel.app",
    "os-e2e-computer": "The hosted computer that live-check starts and stops (EZIL_E2E_COMPUTER_ID)",
    "os-aws-app-host": "os-staging.ezil.work app host and its os-staging/images/ release prefix",
    "gateway-worker": "Cloudflare Worker ezil-ai-gateway-staging (ai-staging.ezil.work)",
    "works-preview": "Vercel aliases works-preview.ezil.work and works-api-preview.ezil.work",
}
# Flags each command takes; any other flag is rejected rather than ignored.
# Original commands still accept (and validate) every flag they always took.
FLAGS = {
    "acquire": {"owner", "scope", "ttl", "wait"},
    "release": {"owner", "scope", "ttl", "wait"},
    "assert": {"owner", "scope", "ttl", "wait", "min_remaining"},
    "resource acquire": {"owner", "resource", "ttl", "wait"},
    "resource release": {"owner", "resource", "generation"},
    "resource assert": {"owner", "resource", "generation", "min_remaining"},
    "fence": {"resource", "generation"},
    "reconcile": {"resource", "generation"},
    "reconcile-legacy": {"owner", "expires_at"},
    "status": set(), "cutover": set(), "rollback": set(), "restore": set(),
}


def aws(*args):
    return subprocess.run(
        ["aws", "dynamodb", *args, "--table-name", TABLE, "--region", REGION,
         "--output", "json"],
        text=True, capture_output=True, check=False,
    )


def acquire(owner, ttl, wait, scope=SCOPE):
    deadline = time.monotonic() + wait
    while True:
        now = int(time.time())
        item = {"scope": {"S": scope}, "owner": {"S": owner},
                "expires_at": {"N": str(now + ttl)}}
        result = aws(
            "put-item", "--item", json.dumps(item),
            "--condition-expression",
            "attribute_not_exists(#s) OR #e < :now OR #o = :owner",
            "--expression-attribute-names",
            json.dumps({"#s": "scope", "#e": "expires_at", "#o": "owner"}),
            "--expression-attribute-values",
            json.dumps({":now": {"N": str(now)}, ":owner": {"S": owner}}),
        )
        if result.returncode == 0:
            print(f"Shared lease acquired by {owner} until {now + ttl}")
            return 0
        if "ConditionalCheckFailedException" not in result.stderr:
            print("AWS shared lease request failed; check DynamoDB permissions and region", file=sys.stderr)
            return 1
        if time.monotonic() >= deadline:
            print("Scope is reserved by another run; timed out waiting", file=sys.stderr)
            return 2
        time.sleep(min(20, max(1, deadline - time.monotonic())))


def release(owner, scope=SCOPE):
    result = aws(
        "delete-item", "--key", json.dumps({"scope": {"S": scope}}),
        "--condition-expression", "#o = :owner",
        "--expression-attribute-names", json.dumps({"#o": "owner"}),
        "--expression-attribute-values", json.dumps({":owner": {"S": owner}}),
    )
    if result.returncode == 0:
        print(f"Shared lease released by {owner}")
        return 0
    if "ConditionalCheckFailedException" in result.stderr:
        print("Shared lease is no longer owned by this run", file=sys.stderr)
        return 2
    print("AWS shared lease release failed", file=sys.stderr)
    return 1


def assert_owner(owner, scope=SCOPE, margin=120):
    result = aws("get-item", "--key", json.dumps({"scope": {"S": scope}}), "--consistent-read")
    if result.returncode:
        print("Lease read failed", file=sys.stderr)
        return 1
    try:
        item = json.loads(result.stdout)["Item"]
        valid = item["owner"]["S"] == owner and int(item["expires_at"]["N"]) > int(time.time()) + margin
    except (KeyError, ValueError, TypeError):
        valid = False
    if not valid:
        print("Lease is absent, expired, or owned by another run", file=sys.stderr)
        return 2
    return 0


def read():
    """Consistent read of the shared-staging item: (item or None, ok)."""
    result = aws("get-item", "--key", json.dumps({"scope": {"S": SCOPE}}), "--consistent-read")
    if result.returncode:
        print("Lease read failed", file=sys.stderr)
        return None, False
    return json.loads(result.stdout or "{}").get("Item"), True


def is_umbrella(item):
    return bool(item) and item["owner"]["S"] == UMBRELLA


def state(item):
    """Resource holds and mode; an absent or original lease holds nothing in shared mode."""
    if not is_umbrella(item):
        return {}, "shared"
    holds = {name: {key: int(value["N"]) if "N" in value else value["S"] for key, value in hold["M"].items()}
             for name, hold in item["holds"]["M"].items()}
    return holds, item["mode"]["S"]


def legacy_blocker(item, now):
    """An original shared-staging lease excludes every resource until released or reconciled.

    Its provider operations may outlive its expiry, so expiry alone frees nothing here.
    """
    if not item or is_umbrella(item):
        return None
    owner, expires = item["owner"]["S"], int(item["expires_at"]["N"])
    return f"original lease {owner}" + ("" if expires >= now else
                                        f" (expired: release it, or reconcile-legacy --owner {owner} --expires-at {expires})")


def live(hold, owner, generation, now):
    return (hold["owner"], hold["generation"]) == (owner, generation) and hold["expires_at"] > now


def write(seen, holds, mode):
    """Compare-and-set the umbrella against the exact item version read."""
    # Original callers stay out while any hold is live or expired-unreleased,
    # and in the retired and draining modes.
    busy = mode != "shared" or any(hold["owner"] for hold in holds.values())
    item = {"scope": {"S": SCOPE}, "owner": {"S": UMBRELLA}, "rev": {"S": secrets.token_hex(16)},
            "expires_at": {"N": str(FOREVER if busy else 0)}, "mode": {"S": mode},
            "holds": {"M": {name: {"M": {key: {"N" if isinstance(value, int) else "S": str(value)}
                                         for key, value in hold.items()}} for name, hold in holds.items()}}}
    # Only an absent row or the umbrella is ever replaced; never an original lease.
    if seen is None:
        args = ["attribute_not_exists(#s)", "--expression-attribute-names", json.dumps({"#s": "scope"})]
    else:
        args = ["#v = :v", "--expression-attribute-names", json.dumps({"#v": "rev"}),
                "--expression-attribute-values", json.dumps({":v": seen["rev"]})]
    result = aws("put-item", "--item", json.dumps(item), "--condition-expression", *args)
    if result.returncode == 0:
        return 0
    if "ConditionalCheckFailedException" in result.stderr:
        return CONFLICT
    print("AWS resource lease write failed; check DynamoDB permissions and region", file=sys.stderr)
    return 1


def acquire_resources(owner, names, ttl, wait):
    """Hold every name or none, for one TTL; there is no renewal."""
    deadline, conflicts, token = time.monotonic() + wait, 0, secrets.token_hex(8)
    while True:
        now = int(time.time())
        found, ok = read()
        if not ok:
            return 1
        holds, mode = state(found)
        # A retried PutItem whose first attempt committed reports a conflict;
        # the fresh token in the row shows the hold is ours.
        ours = conflicts and all(holds.get(name, FREE)["generation"] == token for name in names)
        # Any hold on these names blocks, as does any hold by the same owner label.
        blocker = None if ours else legacy_blocker(found, now) or (mode == "draining" and "a rollback drain") or next(
            (f"{hold['owner']} on {name}" + ("" if hold["expires_at"] > now else " (expired: reconcile it first)")
             for name, hold in sorted(holds.items()) if hold["owner"] and (name in names or hold["owner"] == owner)),
            None)
        if blocker is None:
            taken = {name: {"owner": owner, "generation": token, "expires_at": now + ttl} for name in names}
            result = 0 if ours else write(found, {**holds, **taken}, mode)
            if result == 0:
                expires = holds[names[0]]["expires_at"] if ours else now + ttl
                print(f"Resource lease {', '.join(names)} held by {owner} until {expires}")
                print(f"generation {token}")
            if result != CONFLICT:
                return result
            conflicts += 1
            if conflicts <= 10:
                continue  # lost a race, or the write committed before a retry: re-read at once
            blocker = "concurrent writers"
        if time.monotonic() >= deadline:
            print(f"Resource is reserved by {blocker}; timed out waiting", file=sys.stderr)
            return 2
        time.sleep(min(20, max(1, deadline - time.monotonic())))


def update_holds(check, after, problem):
    """Set the named holds to after once check passes, retrying lost races."""
    for attempt in range(10):
        now = int(time.time())
        found, ok = read()
        if not ok:
            return 1
        holds, mode = state(found)
        # A retried PutItem whose first attempt committed reports a conflict.
        if attempt and all(holds.get(name) == hold for name, hold in after.items()):
            return 0
        if not check(holds, now):
            print(problem, file=sys.stderr)
            return 2
        result = write(found, {**holds, **after}, mode)
        if result != CONFLICT:
            return result
    print("Resource lease update kept losing races; retry", file=sys.stderr)
    return 1


def release_resources(owner, names, generation):
    """Normal release by the live holder: the next acquisition may start at once."""
    result = update_holds(
        lambda holds, now: all(live(holds.get(name, FREE), owner, generation, now) for name in names),
        {name: {**FREE, "generation": generation} for name in names},
        "Not a live hold of this owner and generation; an expired hold needs reconcile")
    if result == 0:
        print(f"Resource lease {', '.join(names)} released by {owner}")
    return result


def reconcile(names, generation):
    """Free expired holds of generation once their SSM/Worker operations are terminal."""
    result = update_holds(
        lambda holds, now: all(holds.get(name, FREE)["generation"] == generation and holds[name]["owner"]
                               and holds[name]["expires_at"] + RECONCILE_AFTER <= now for name in names),
        # A fresh generation fails any fence taken before the unknown outcome.
        {name: {**FREE, "generation": secrets.token_hex(8)} for name in names},
        f"Only a hold of this generation expired over {RECONCILE_AFTER}s ago and unreleased can be reconciled")
    if result == 0:
        print(f"Resource lease {', '.join(names)} reconciled")
    return result


def reconcile_legacy(owner, expires_at):
    """Delete exactly this expired original lease once its provider operations are terminal."""
    now = int(time.time())
    result = aws(
        "delete-item", "--key", json.dumps({"scope": {"S": SCOPE}}),
        "--condition-expression", "attribute_not_exists(#v) AND #o = :o AND #e = :e AND #e < :now",
        "--expression-attribute-names", json.dumps({"#v": "rev", "#o": "owner", "#e": "expires_at"}),
        "--expression-attribute-values",
        json.dumps({":o": {"S": owner}, ":e": {"N": str(expires_at)}, ":now": {"N": str(now - RECONCILE_AFTER)}}),
    )
    if result.returncode == 0:
        print(f"Original lease of {owner}, expired at {expires_at}, reconciled at {now}")
        return 0
    if "ConditionalCheckFailedException" in result.stderr:
        print(f"No original lease of exactly that owner and expiry expired over {RECONCILE_AFTER}s ago", file=sys.stderr)
        return 2
    print("AWS original lease reconcile failed", file=sys.stderr)
    return 1


def assert_resources(owner, names, generation, margin):
    found, ok = read()
    if not ok:
        return 1
    later = int(time.time()) + margin
    holds = state(found)[0]
    if not (is_umbrella(found) and int(found["expires_at"]["N"]) == FOREVER
            and all(live(holds.get(name, FREE), owner, generation, later) for name in names)):
        print("Resource lease is absent, too short, or held by another owner or generation", file=sys.stderr)
        return 2
    return 0


def fence(name, generation):
    """Pass only if nobody acquired or reconciled name since generation's clean release."""
    found, ok = read()
    if not ok:
        return 1
    hold = state(found)[0].get(name, FREE)
    if hold["generation"] != generation or hold["owner"]:
        print(f"{name} was acquired, is held, or was reconciled since generation {generation}", file=sys.stderr)
        return 2
    print(f"{name} unchanged since generation {generation}")
    return 0


def status():
    found, ok = read()
    if not ok:
        return 1
    holds, mode = state(found)
    print(json.dumps({"owner": found and found["owner"]["S"], "expires_at": found and int(found["expires_at"]["N"]),
                      "mode": mode, "holds": holds}, sort_keys=True))
    return 0


def set_mode(target):
    """cutover retires original leases; rollback drains resource holds; restore readmits original leases."""
    for attempt in range(10):
        now = int(time.time())
        found, ok = read()
        if not ok:
            return 1
        holds, mode = state(found)
        busy = sorted(name for name, hold in holds.items() if hold["owner"])
        if attempt and is_umbrella(found) and mode == target:
            return 0  # a retried PutItem whose first attempt committed reported a conflict
        if target == "retired" and legacy_blocker(found, now):
            problem = f"Cut over only from a free row, not an {legacy_blocker(found, now)}"
        elif target == "draining" and not is_umbrella(found):
            problem = "No resource leases to drain"
        elif target == "shared" and (mode != "draining" or busy):
            problem = f"Restore needs a rollback drain with no live or expired holds (mode {mode}, held {busy})"
        else:
            result = write(found, holds, target)
            if result == 0:
                print(f"Staging lease mode {mode} -> {target}")
            if result != CONFLICT:
                return result
            continue
        print(problem, file=sys.stderr)
        return 2
    return 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["acquire", "release", "assert", "fence", "reconcile",
                                            "reconcile-legacy", "status", "cutover", "rollback", "restore"])
    parser.add_argument("--owner")
    parser.add_argument("--scope", choices=["shared-staging", "shared-production"])
    parser.add_argument("--resource", action="append", choices=sorted(RESOURCES))
    parser.add_argument("--generation")
    parser.add_argument("--ttl", type=int)
    parser.add_argument("--wait", type=int)
    parser.add_argument("--min-remaining", type=int)
    parser.add_argument("--expires-at", type=int)
    args = parser.parse_args()
    names = sorted(set(args.resource or []))
    command = ("resource " if names and args.command in ("acquire", "release", "assert") else "") + args.command
    given = {flag for flag in vars(args) if flag != "command" and getattr(args, flag) is not None}
    if given - FLAGS[command]:
        extra = ", --".join(sorted(flag.replace("_", "-") for flag in given - FLAGS[command]))
        parser.error(f"{args.command} does not take --{extra}")
    if "owner" in FLAGS[command] and (not args.owner or len(args.owner) > 200):
        parser.error("invalid owner")
    if "generation" in FLAGS[command] and not args.generation:
        parser.error(f"{args.command} needs the acquisition's --generation")
    if args.generation is not None and not re.fullmatch(r"[0-9a-f]{16}", args.generation):
        parser.error("invalid generation")
    if command in ("fence", "reconcile") and not names or command == "fence" and len(names) != 1:
        parser.error(f"{args.command} needs {'one' if command == 'fence' else 'a'} --resource")
    margin = 120 if args.min_remaining is None else args.min_remaining
    wait = 1800 if args.wait is None else args.wait
    if margin < 0 or wait < 0:
        parser.error("invalid wait or min-remaining")
    if command == "fence":
        return fence(names[0], args.generation)
    if command == "reconcile":
        return reconcile(names, args.generation)
    if command == "reconcile-legacy":
        if args.expires_at is None:
            parser.error("reconcile-legacy needs the lease's exact --expires-at")
        return reconcile_legacy(args.owner, args.expires_at)
    if command == "status":
        return status()
    if command in ("cutover", "rollback", "restore"):
        return set_mode({"cutover": "retired", "rollback": "draining", "restore": "shared"}[command])
    if names:
        ttl = 1800 if args.ttl is None else args.ttl
        if ttl < 1 or ttl > MAX_RESOURCE_TTL or wait > MAX_RESOURCE_TTL:
            parser.error("invalid ttl or wait")
        if command == "resource acquire":
            return acquire_resources(args.owner, names, ttl, wait)
        if command == "resource assert":
            return assert_resources(args.owner, names, args.generation, margin)
        return release_resources(args.owner, names, args.generation)
    ttl = 5400 if args.ttl is None else args.ttl
    if ttl < 1 or ttl > MAX_LEASE_TTL_SECONDS:
        parser.error("invalid owner, ttl, or wait")
    scope = args.scope or SCOPE
    if command == "acquire":
        return acquire(args.owner, ttl, wait, scope)
    if command == "assert":
        return assert_owner(args.owner, scope, margin)
    return release(args.owner, scope)


if __name__ == "__main__":
    sys.exit(main())
