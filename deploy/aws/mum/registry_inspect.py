#!/usr/bin/env python3
"""No-secret readback of the app secret's release registry: invariants only, never a value.

Usage: <a read-only SecretString on stdin> | python3 -I deploy/aws/mum/registry_inspect.py
Prints one JSON object of counts, byte sizes, SHA-256 digests and verdicts; exits 1 if any invariant fails.
No AWS call, no file write. Values (records, ARNs, digests, keys of other entries) are never printed.
"""
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import registry_codec as codec  # noqa: E402
import rebase_manifest as release  # noqa: E402

KEY, REGION = "EZIL_AWS_LIFECYCLE_DEPLOYMENTS", "ap-south-1"
SECRET_STRING_BYTES, APP_ENV_VALUE_BYTES, CAPACITY = 65536, 65504, 52
TUPLE = ("accountId", "region", "namespace", "amiId", "launchTemplateId", "launchTemplateVersion", "stateMachineVersionArn",
         "lowerImageDigest", "previousLowerImageDigest", "preparationStateMachineVersionArn", "recoveryStateMachineVersionArn")


def compact(value, **options):
    return json.dumps(value, separators=(",", ":"), **options)


def inspect(secret_string):
    outer = release.loads(secret_string)  # duplicate keys and non-finite numbers refused
    raw = outer[KEY]
    deployments = release.loads(raw) if isinstance(raw, str) else raw
    d = deployments[REGION]
    stored = d.get("releases")
    encoding = "release-registry/compact-1" if codec.is_envelope(stored) else "legacy"
    records = codec.decode(stored) if encoding != "legacy" else stored
    if encoding != "legacy" and compact(codec.encode(records)) != compact(stored):
        # The decoder already refuses a non-canonical envelope; prove the round trip both ways anyway.
        raise ValueError("non-canonical compact registry")
    expanded = {**deployments, REGION: {**d, "releases": records}}
    value = compact(expanded)
    record_digests = [hashlib.sha256(compact(dict(sorted(r.items()))).encode()).hexdigest() for r in records]
    targets = [r for r in records if all(r.get(k) == d.get(k) for k in TUPLE)]
    report = {
        "encoding": encoding, "records": len(records), "stringMap": isinstance(raw, str),
        "killSwitchClosed": outer.get("EZIL_AWS_KILL_SWITCH") == "1",
        "secretBytes": len(compact(outer).encode()), "expandedValueBytes": len(value.encode()),
        "appEnvLineBytes": len(("EZIL_AWS_LIFECYCLE_DEPLOYMENTS=" + value).encode()),
        "registrySha256": hashlib.sha256(compact(records, sort_keys=True).encode()).hexdigest(),
        "releasesSha256": hashlib.sha256(compact(records, ensure_ascii=False).encode()).hexdigest(),
        "recordDigestsSha256": hashlib.sha256("\n".join(record_digests).encode()).hexdigest(),
        "lastRecordSha256": record_digests[-1] if record_digests else None,
        "deployedTupleMatches": len(targets),
        "createdAtOrdered": all(a["createdAt"] <= b["createdAt"] for a, b in zip(records, records[1:])),
        "uniquePairs": len({(r["lowerImageDigest"], r["amiId"]) for r in records}) == len(records),
    }
    report["withinLimits"] = (report["secretBytes"] <= SECRET_STRING_BYTES and report["expandedValueBytes"] <= APP_ENV_VALUE_BYTES
                              and 1 <= report["records"] <= CAPACITY and not (report["stringMap"] and encoding != "legacy"))
    report["ok"] = (report["withinLimits"] and report["killSwitchClosed"] and report["deployedTupleMatches"] == 1
                    and report["createdAtOrdered"] and report["uniquePairs"])
    return report


def main():
    try:
        report = inspect(sys.stdin.read())
    except Exception:
        print(json.dumps({"ok": False, "error": "registry unreadable or refused (details suppressed)"}))
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
