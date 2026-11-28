"""cloudflared supervision (C-6 step 5/6).

Runs cloudflared with the per-epoch token passed in the ENVIRONMENT (TUNNEL_TOKEN), not
argv, and restarts it on failure with capped backoff. A fence (the fence file, written by
the control channel on an epoch change or a stop) or a token whose epoch is not this
lease's stops cloudflared and wipes the local token.

SIGTERM stops cloudflared and wipes the token only when this host is going away: the agent
committed to stopping (runDir/stopping or runDir/shutdown-pending; its shutdown also writes
the fence) or systemd reports the system `stopping`. Any other SIGTERM (a unit restart, e.g.
needrestart after a library upgrade) and an exception keep the token, so the restarted
supervisor reconnects with it; an unreadable system state keeps it too. Keeping it is safe:
the agent fences before every poweroff, a token from another epoch is refused below, and a
same-epoch token is already reused across a same-instance reboot (cli.enroll_or_reuse).
Incident da062ae8: a restart that wiped it left the unit refusing (tunnel_token_missing,
exit 2, never restarted) while the instance kept running.
"""
import json
import os
import signal
import subprocess
import time

from . import canary, desktop
from .enroll import TOKEN_FILE, wipe
from .fsops import Refused

SHUTDOWN_PENDING = "shutdown-pending"   # = agent.SHUTDOWN_PENDING (agent imports this module)
# systemd's own answer; tests patch this. Anything but "stopping", or no answer, keeps the token.
SYSTEM_STATE_CMD = ("/usr/bin/systemctl", "is-system-running")


def fence_path(cfg):
    return os.path.join(cfg.runDir, "fence")


def fence(cfg, reason):
    os.makedirs(cfg.runDir, mode=0o700, exist_ok=True)
    with open(fence_path(cfg), "w") as f:
        json.dump({"reason": reason, "at": int(time.time())}, f)


def system_state(timeout=5):
    """One of canary.SYSTEM_STATES, or "unknown" when systemd does not answer in time."""
    try:
        out = subprocess.run(SYSTEM_STATE_CMD, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                             timeout=timeout).stdout.strip()
    except (OSError, subprocess.SubprocessError, ValueError):
        return "unknown"
    return out if out in canary.SYSTEM_STATES else "unknown"


def host_stopping(cfg):
    """The agent is stopping this host: runDir/stopping (a blocked idle flush clears it again),
    or its shutdown began (it writes shutdown-pending and the fence before any quiesce)."""
    return any(os.path.exists(os.path.join(cfg.runDir, name))
               for name in ("fence", desktop.STOPPING, SHUTDOWN_PENDING))


def wipe_on_exit(cfg, reason):
    """Wipe on a fence or a foreign-epoch token, or when the host or system is stopping."""
    if reason in ("fence", "token_epoch_mismatch") or host_stopping(cfg):
        return True
    return system_state() == "stopping"


def _stop(child, grace=10):
    if child is None or child.poll() is not None:
        return
    child.terminate()
    try:
        child.wait(grace)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def supervise(cfg, lease, max_backoff=30, poll=0.5, log=lambda m: print(m, flush=True)):
    tok_path = os.path.join(cfg.stateDir, TOKEN_FILE)
    stop = {"sig": False}
    signal.signal(signal.SIGTERM, lambda *_: stop.__setitem__("sig", True))
    signal.signal(signal.SIGINT, lambda *_: stop.__setitem__("sig", True))
    try:
        with open(tok_path, encoding="utf-8") as f:
            tok = json.load(f)
    except (OSError, ValueError):
        raise Refused("tunnel_token_missing")
    child, backoff, restarts, reason = None, 1, 0, None
    try:
        while True:
            if stop["sig"]:
                reason = "sigterm"
            elif os.path.exists(fence_path(cfg)):
                reason = "fence"
            elif (tok.get("generation"), tok.get("leaseEpoch")) != (lease["generation"], lease["leaseEpoch"]):
                reason = "token_epoch_mismatch"
            if reason:
                break
            if child is None or child.poll() is not None:
                if child is not None:
                    restarts += 1
                    log(f"cloudflared exited ({child.returncode}); restart #{restarts} in {backoff}s")
                    t_end = time.time() + backoff
                    while time.time() < t_end and not stop["sig"] and not os.path.exists(fence_path(cfg)):
                        time.sleep(poll)
                    backoff = min(backoff * 2, max_backoff)
                    if stop["sig"] or os.path.exists(fence_path(cfg)):
                        continue
                env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "TUNNEL_TOKEN": tok["token"]}
                child = subprocess.Popen([cfg.cloudflaredBin, "tunnel", "--no-autoupdate", "run"], env=env,
                                         stdin=subprocess.DEVNULL, start_new_session=True)
                started = time.time()
            elif time.time() - started > 60:
                backoff = 1
            time.sleep(poll)
    finally:
        _stop(child)
        wiped = False
        if wipe_on_exit(cfg, reason):
            wiped = wipe(tok_path)
        log(f"cloudflared stopped ({reason or 'error'}); token wiped={wiped}")
        canary.unit_stop(cfg, "cloudflared", "process", reason or "error", token_kept=os.path.exists(tok_path))
    return reason, restarts
