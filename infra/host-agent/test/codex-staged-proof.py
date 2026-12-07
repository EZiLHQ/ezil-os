#!/usr/bin/env python3
"""Staged proof of the managed Codex path, os-staging only, run by the release lead in the staging window:
stock codex-cli 0.173.0 -> CodexPanelService.launch_env (managed CODEX_HOME) -> codex_forwarder -> the os-staging
Gateway (CODEX_NATIVE_RESPONSES=on, CODEX_NATIVE_REPLAY=per_item_output) -> Bedrock, with the 5-minute ezg_ grant
from codex_grant.ExchangeSource fed by the os-codex-qa fixture files (Gateway SQL 91). Two turns: a tool loop
(`codex exec`), then `codex exec resume --last`, whose request replays the earlier turns' Bedrock-signed encrypted
reasoning.

Not the editor panel: no guest relay or host launcher exists yet, so Codex runs here, as this process's child,
with only the managed CODEX_HOME (never ~/.codex) and the per-launch placeholder added to its environment. Run it
on an operator machine with codex-cli 0.173.0 and egress to the Gateway (computer hosts have no SSM).

Captures no body. The summary has, per request, the forwarder's record: status, outcome, byte counts, key
source, the upstream status, x-ezil-request-id and error code. Per turn it has the exit code and whether the
final message is non-empty. The final text is written only to <out>/turn-<n>.txt (0600) for the lead to read.
It also prints a read-only SQL readback of input_bound_tokens for those request ids: the replay evidence.
Exit 0 only when codex is 0.173.0, turn 0 made at least 2 requests (the tool loop), turn 1 at least 1, both ended
0 with a final message, and every request was 200 ok.

usage (root, on a trusted host, fixture dir 0700 with root-owned 0600 credential/policy/subject-token):
  python3 -I codex-staged-proof.py <host-agent lib dir> <out dir, new> <fixture dir> [origin]
origin defaults to https://ai-staging.ezil.work.
"""
import json
import os
import socket
import subprocess
import sys

LIB, OUT, FIXTURE = sys.argv[1], sys.argv[2], sys.argv[3]
ORIGIN = sys.argv[4] if len(sys.argv) > 4 else "https://ai-staging.ezil.work"
sys.path.insert(0, LIB)
from ezil_host import codex_grant, codex_service  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

MODEL = "gpt-6.1-sol"
CODEX_VERSION = "codex-cli 0.173.0"
TURNS = ("Run the shell command `echo ezil-codex-proof` with your exec tool, then reply with its output only.",
         "Reply with the single word DONE.")


class Gate:
    """One synthetic owner operation for this proof: two launches, gpt-6.1-sol only."""

    def __init__(self, intent):
        self.intent, self.used = intent, 0

    def current(self):
        return self.intent

    def remaining(self, i):
        return max(0, i["maxLaunches"] - self.used), 0

    def authorize(self, model, operation_id=None, probe=False):
        if operation_id != self.intent["operationId"] or model not in self.intent["models"] or self.used >= 2:
            raise Refused("panel_not_authorized")
        self.used += 1
        return self.intent


def listen(_netns, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", port))
    s.listen(16)
    return s


def main():
    # The Gateway's Codex native allow-list is the 0.173.0 wire; another build proves nothing about it.
    version = subprocess.run(["codex", "--version"], capture_output=True, text=True, timeout=30).stdout.strip()
    if version != CODEX_VERSION:
        raise SystemExit(f"need {CODEX_VERSION}, found {version!r}")
    os.makedirs(OUT, mode=0o700)
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    binding = {"computerId": "00000000-0000-4000-8000-00000000c0de", "generation": 1, "bootId": "staged-proof"}
    intent = {"operationId": "staged-proof", **binding, "models": [MODEL], "maxLaunches": 2, "notAfter": 2**62}
    records = []
    grants = codex_grant.ExchangeSource(ORIGIN, *codex_grant.fixture_inputs(FIXTURE))
    home = os.path.join(OUT, "codex-home")
    svc = codex_service.CodexPanelService(binding, codex_service.settings({"forwarderPort": port}), gate=Gate(intent),
                                          grant_provider=grants, upstream=ORIGIN, home=home, netns_path=None,
                                          namespaces=lambda: {"pid": 1, "mnt": 1}, runtime_home=home,
                                          meter=records.append, listen=listen)
    if svc.tick() is not True:
        raise SystemExit("codex panel did not turn on")
    work = os.path.join(OUT, "work")
    os.mkdir(work, 0o700)
    base_env = {k: v for k, v in os.environ.items() if not k.startswith(("OPENAI", "CODEX"))}
    runs = []
    try:
        for n, (argv, prompt) in enumerate(((["codex", "exec", "--skip-git-repo-check", "-s", "read-only", "-C", work], TURNS[0]),
                                            (["codex", "exec", "resume", "--last", "--skip-git-repo-check"], TURNS[1]))):
            env = dict(base_env)
            env.update(svc.launch_env())
            first = len(records)
            last = os.path.join(OUT, f"turn-{n}.txt")
            try:
                p = subprocess.run(argv + ["-o", last, prompt], env=env, capture_output=True, text=True, timeout=300,
                                   stdin=subprocess.DEVNULL, cwd=work)
                code = p.returncode
            except subprocess.TimeoutExpired:
                code = 124
            try:
                os.chmod(last, 0o600)
                final = os.path.getsize(last) > 0
            except OSError:
                final = False
            runs.append({"turn": n, "exit": code, "finalMessage": final, "requests": len(records) - first})
    finally:
        svc.stop()
    keep = ("status", "outcome", "requestBytes", "responseBytes", "keySource", "upstreamStatus", "upstreamRequestId",
            "upstreamCode", "model", "startedAt", "endedAt")
    ids = [r.get("upstreamRequestId") for r in records]
    summary = {"origin": ORIGIN, "model": MODEL, "codex": version, "runs": runs,
               "requests": [{k: r.get(k) for k in keep} for r in records],
               # Replay evidence without bodies: under per_item_output each replayed item adds the alias's 32,000 to
               # input_bound_tokens. Expect 0, 1, then 2 or more replayed items in order.
               "readback": "select id, status, input_bound_tokens from ezil_ai.requests where id in ("
                           + ", ".join(f"'{i}'" for i in ids if i) + ") order by created_at;"}
    with open(os.path.join(OUT, "summary.json"), "w") as f:
        json.dump(summary, f, indent=1)
    print(json.dumps(summary, indent=1))
    # Turn 0 must be a tool loop (at least a call and its follow-up); turn 1 a further request.
    ok = all(r["exit"] == 0 and r["finalMessage"] for r in runs) and len(runs) == 2 \
        and runs[0]["requests"] >= 2 and runs[1]["requests"] >= 1 \
        and all(r["status"] == 200 and r["outcome"] == "ok" for r in records)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
