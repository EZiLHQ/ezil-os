"""Build AWS-RunShellScript parameters for the read-only staging check.

    ssm-params.py preflight <out.json>
    ssm-params.py verify <since ISO-8601 UTC, e.g. 2026-12-07T14:05:00Z> [client_request_id] <out.json>

Every argument is validated against a closed pattern and embedded as JSON, never interpolated into the shell.
The script runs `node` inside the OS staging web container on stdin; it reads env there and prints metadata only.
"""
import json
from pathlib import Path
import re
import sys

ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
CONTAINER = "ezil-os-staging-web-1"

args = sys.argv[1:]
mode, out = args[0], Path(args[-1])
if mode == "preflight" and len(args) == 2:
    params = {"mode": "preflight"}
elif mode == "verify" and len(args) in (3, 4) and ISO.match(args[1]) and (len(args) == 3 or UUID.match(args[2])):
    params = {"mode": "verify", "since": args[1], "clientRequestId": args[2] if len(args) == 4 else None}
else:
    sys.exit(__doc__)
body = (Path(__file__).resolve().parent / "verify-staging.cjs").read_text()
assert "EZIL_FIXTURE_READ" not in body
script = f"const ARGS = {json.dumps(params)};\n{body}"
command = f"set -eu\ndocker exec -i {CONTAINER} node <<'EZIL_FIXTURE_READ'\n{script}EZIL_FIXTURE_READ\n"
out.write_text(json.dumps({"commands": [command], "executionTimeout": ["120"]}))
print(f"wrote {out}: {params}")
