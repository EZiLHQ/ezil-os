"""Host-clean, overlay, network namespace, OCI spec and the runc desktop.

The spec reuses the image's environment and entrypoint (as local mode's run-spec.ts
does) and applies §3a.3: Docker's default 14 capabilities only, noNewPrivileges,
seccomp (security/seccomp.json), AppArmor profile `ezil-desktop`, pids limit, read-only
hosts/hostname/resolv.conf, tmpfs /tmp and /run, data-volume binds nosuid,nodev
(profiles also noexec, §3a.9). The merged overlay itself is mounted nodev (§3a.7).
"""
import base64
import json
import os
import re
import secrets
import signal
import stat
import subprocess
import time
from urllib.parse import urlsplit

from . import canary, config as cfgmod, vendor_cli, vendor_codex
from .fsops import DIR_FLAGS, Refused, clear_dir, open_dir_below, read_regular_at, remove_singletons

# Docker's default set MINUS CAP_NET_RAW: no raw/packet sockets, so no forged packets
# (the anti-spoof rule is the network-side fence). The desktop boots without it (test-boot).
CAPS = ["CAP_CHOWN", "CAP_DAC_OVERRIDE", "CAP_FSETID", "CAP_FOWNER", "CAP_MKNOD", "CAP_SETGID",
        "CAP_SETUID", "CAP_SETFCAP", "CAP_SETPCAP", "CAP_NET_BIND_SERVICE", "CAP_SYS_CHROOT", "CAP_KILL",
        "CAP_AUDIT_WRITE"]
OVL_OPTS = "index=off,redirect_dir=off,metacopy=off,xino=off"
PROFILE_ENV = {
    "CHROME_PROFILE_DIR": "/var/lib/ezil-profiles/chrome",
    "CODE_SERVER_USER_DATA_DIR": "/var/lib/ezil-profiles/code-server-data",
    "CODE_SERVER_EXTENSIONS_DIR": "/var/lib/ezil-profiles/code-server-extensions",
    "EZIL_PERSISTENT_PROFILES": "1",
}

# Terminal history that survives a stop with terminals still open. Bash writes
# ~/.bash_history only when a shell exits, and a stop that ends in KILL never lets it.
# Injected from the host, never by editing the image: the container env reaches the
# only user terminal (code-server's: start-desktop.sh -> start-neko.sh -> setsid
# code-server -> `bash --init-file shellIntegration-bash.sh`, which keeps an inherited
# PROMPT_COMMAND), and a read-only /etc/profile.d file covers login shells that reset
# the env. The user's own ~/.bashrc still wins: it runs after both.
HISTORY_PROMPT = "history -a; shopt -s histappend"
HISTORY_PROFILE = """# Managed by ezil-host-agent (read-only). Interactive bash appends each command to
# $HISTFILE at every prompt, so history survives a stop with terminals still open.
if [ -n "${BASH_VERSION:-}" ]; then
  case $- in
    *i*)
      case "${PROMPT_COMMAND:-}" in
        *"history -a"*) ;;
        *) PROMPT_COMMAND="history -a; shopt -s histappend${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;;
      esac ;;
  esac
fi
"""
# Shells that save their history when they get SIGHUP (and then exit). Only those
# attached to a terminal are hung up: that is a user's open terminal, not a script.
HISTORY_SHELLS = ("bash", "zsh")
HANGUP_SETTLE = 3.0
# The last stop's outcome, on the data root (not reachable by the guest), reported at boot.
STOP_RECORD = ".ezil-last-stop.json"


# ------------------------------------------------------------------ WebRTC relay
# An AWS host has no inbound rule: the streamed desktop (neko) works only through a TURN
# relay over outbound TCP/TLS. The Worker pushes one config per epoch through the edge
# (GW-5 `ice`, body digest in the signed path): the relay-only ICE sets, their expiry and
# the sandbox's DERIVED neko credentials (the values the app and the Worker's relay renewal
# use). It lives ONLY in runDir (tmpfs, 0600), never on the data volume, and reaches the
# container as the same env Cloudflare gives neko (worker/src/desktop-mode.ts
# buildNekoIceEnv). Renewal later goes through neko's own admin /api/relay, in place.
DESKTOP_CONFIG = "desktop-config.json"     # runDir: the pushed relay config
ICE_STATE = "desktop-ice.json"             # runDir: how the running desktop was started
AI_STATE = "desktop-ai.json"               # runDir: booleans only, no token
AI_TOKENS = ("proxyToken", "editorToken", "profileEditorToken")
STOPPING = "stopping"                      # runDir: the agent committed to stopping; no desktop may start
# runDir: a reverse-move export holds the desktop down for the host's life (REVERSE-MOVE-CONTRACT
# §2.5 step 3). Only the desktop step honours it: the edge and the tunnel serve the export's chunks
# for up to 185 min, so their (re)starts must never read it. runDir is tmpfs; a retired host takes it.
EXPORT_QUIESCE = "export-quiesce"
RELAY_MIN_AHEAD_MS, RELAY_MAX_AHEAD_MS, CLOCK_SKEW_MS = 60_000, 1_800_000, 5_000
MAX_ICE_SERVERS = MAX_ICE_URLS = 8
NEKO_VALUE_RE = re.compile(r"^[0-9a-f]{32}$")
ICE_URL_RE = re.compile(r"^(turns?|stun):[\x21-\x7e]{1,255}$")
ICE_CRED_RE = re.compile(r"^[\x20-\x7e]{1,512}$")
# Local mode's direct-connect settings can never use a relay (ICE-lite never relays, and a
# NAT1TO1 of 127.0.0.1 advertises loopback); relay mode replaces them.
NEKO_PASSWORD_KEYS = ("NEKO_MEMBER_MULTIUSER_USER_PASSWORD", "NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD")


def _is_turn(url):
    return url.startswith("turn:") or url.startswith("turns:")


def _ice_set(servers, relay_only):
    if not isinstance(servers, list) or not 1 <= len(servers) <= MAX_ICE_SERVERS:
        raise ValueError("ice_config_invalid")
    out, has_turn = [], False
    for s in servers:
        if not isinstance(s, dict) or not set(s) <= {"urls", "username", "credential"}:
            raise ValueError("ice_config_invalid")
        urls = s.get("urls")
        if (not isinstance(urls, list) or not 1 <= len(urls) <= MAX_ICE_URLS
                or not all(isinstance(u, str) and ICE_URL_RE.match(u) for u in urls)):
            raise ValueError("ice_config_invalid")
        if relay_only and not all(_is_turn(u) for u in urls):
            raise ValueError("ice_config_invalid")      # backend: no STUN, so no srflx gathering
        entry = {"urls": list(urls)}
        if any(_is_turn(u) for u in urls):
            user, cred = s.get("username"), s.get("credential")
            if not (isinstance(user, str) and ICE_CRED_RE.match(user) and isinstance(cred, str) and ICE_CRED_RE.match(cred)):
                raise ValueError("ice_config_invalid")
            entry.update(username=user, credential=cred)
            has_turn = True
        elif set(s) - {"urls"}:
            raise ValueError("ice_config_invalid")
        out.append(entry)
    if not has_turn:
        raise ValueError("ice_config_invalid")
    return out


def validate_desktop_config(c, now_ms):
    """The pushed config, normalized, or ValueError('ice_config_invalid'). Mirrors the
    Worker's buildAwsDesktopConfig and neko's /api/relay rules: authenticated TURN in both
    sets, a TURN-only backend, an expiry more than 60 s and at most 30 min ahead, and two
    distinct 32-hex derived neko values (never the image's built-in neko/admin)."""
    base = {"v", "expiresAt", "frontend", "backend", "neko"}
    if not isinstance(c, dict) or not base <= set(c) <= base | {"ai", "codeBrowser"} or c.get("v") != 1:
        raise ValueError("ice_config_invalid")
    code_browser = code_browser_config(c["codeBrowser"]) if "codeBrowser" in c else None
    exp = c["expiresAt"]
    if (not isinstance(exp, int) or isinstance(exp, bool) or exp <= now_ms + RELAY_MIN_AHEAD_MS
            or exp > now_ms + RELAY_MAX_AHEAD_MS + CLOCK_SKEW_MS):
        raise ValueError("ice_config_invalid")
    neko = c["neko"]
    if (not isinstance(neko, dict) or set(neko) != {"user", "admin"}
            or not all(isinstance(neko[k], str) and NEKO_VALUE_RE.match(neko[k]) for k in ("user", "admin"))
            or neko["user"] == neko["admin"]):
        raise ValueError("ice_config_invalid")
    ai = c.get("ai")
    # Optional boot tokens: editorToken (the staged editor bridge) and profileEditorToken (a
    # dormant private-workbench identity, inert until OS admits an owner's request). Each is
    # its own 64-hex value, never equal to the AI proxy token or to each other.
    tokens = [ai[k] for k in AI_TOKENS if k in ai] if isinstance(ai, dict) else []
    if "ai" in c and (not isinstance(ai, dict) or not {"baseUrl", "proxyToken"} <= set(ai) <= {"baseUrl", *AI_TOKENS}
            or not all(isinstance(t, str) and re.fullmatch(r"[0-9a-f]{64}", t) for t in tokens)
            or len(set(tokens)) != len(tokens)
            or not isinstance(ai["baseUrl"], str)
            or not re.fullmatch(r"https://aws-8443-guac-[a-z0-9]{1,16}-[a-z0-9]{1,16}-aws\.[a-z0-9.-]+/ai/v1", ai["baseUrl"])):
        raise ValueError("ice_config_invalid")
    return {**({"ai": dict(ai)} if ai else {}), **({"codeBrowser": code_browser} if code_browser else {}),
            "v": 1, "expiresAt": exp, "frontend": _ice_set(c["frontend"], False),
            "backend": _ice_set(c["backend"], True), "neko": {"user": neko["user"], "admin": neko["admin"]}}


# Code's in-desktop Browser tool (extensions/ezil-models code-mcp.ts -> the sidecar's loopback-only
# /internal/code/browser/open-url, worker/sidecar/server.mjs). Cloudflare turns it on through the
# Worker's container boot env (worker/src/index.ts browserOpenBootEnv); on AWS the only trusted
# source is this pushed config, and only a host that advertises `codeBrowser` is ever sent the key.
# It carries the finite origin list alone: the boot capability is minted inside the desktop
# (start-neko.sh) and never leaves it. Stricter than the sidecar's browserOpenOrigins, which drops
# the whole set on any bad entry: https on a DNS name with no port, or this desktop's own
# http://127.0.0.1:<port> above 1023 that is not a reserved desktop port (mcp-browser-open.mjs).
CODE_BROWSER_MAX_ORIGINS = 20
# The joined list's bound: the sidecar's own 2,048-character URL limit, and room in the 16 KiB push (MAX_ICE_BODY).
CODE_BROWSER_MAX_ORIGINS_CHARS = 2048
CODE_BROWSER_RESERVED_PORTS = frozenset({3000, 3002, 4243, 8080, 8181, 8443, 9090, 9222, 9223})
CODE_BROWSER_HTTPS_RE = re.compile(r"https://([a-z0-9-]+(?:\.[a-z0-9-]+)+)")
CODE_BROWSER_LOOPBACK_RE = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{3,4})")
# A last label the URL parser reads as a number (decimal or 0x hex): an IPv4 form it rewrites or refuses.
CODE_BROWSER_NUMERIC_LABEL_RE = re.compile(r"[0-9]+|0x[0-9a-f]*")


def code_browser_origin(value):
    """True for one origin the sidecar would admit exactly as written (its own URL.origin)."""
    if not isinstance(value, str):
        return False
    m = CODE_BROWSER_HTTPS_RE.fullmatch(value)
    if m:
        labels = m.group(1).split(".")
        # Never a numeric last label or an `xn--` label (punycode the parser may refuse): either way the
        # sidecar would drop the whole set.
        return (len(m.group(1)) <= 253 and labels[-1] != "localhost"
                and not CODE_BROWSER_NUMERIC_LABEL_RE.fullmatch(labels[-1]) and all(
                    len(label) <= 63 and not label.startswith("-") and not label.endswith("-")
                    and not label.startswith("xn--") for label in labels))
    m = CODE_BROWSER_LOOPBACK_RE.fullmatch(value)
    return bool(m) and 1024 <= int(m.group(1)) <= 65535 and int(m.group(1)) not in CODE_BROWSER_RESERVED_PORTS


def code_browser_config(value):
    """{"origins": [...]} normalized with the staging origin first, plus `"sessions": True` when the
    Worker admitted this computer to the Browser session tools (launch, navigate, snapshot, click,
    close: the sidecar's EZIL_CODE_BROWSER_SESSIONS); without it the tool is open-url only.
    Anything else is ValueError('ice_config_invalid'). The Profile Builder's origin is always kept:
    the sidecar reads both from the same env."""
    if (not isinstance(value, dict) or set(value) not in ({"origins"}, {"origins", "sessions"})
            or value.get("sessions", True) is not True or not isinstance(value["origins"], list)
            or not 1 <= len(value["origins"]) <= CODE_BROWSER_MAX_ORIGINS
            or not all(code_browser_origin(o) for o in value["origins"])
            or len(set(value["origins"])) != len(value["origins"])):
        raise ValueError("ice_config_invalid")
    origins = [BROWSER_STAGE_ORIGIN] + [o for o in value["origins"] if o != BROWSER_STAGE_ORIGIN]
    if len(origins) > CODE_BROWSER_MAX_ORIGINS or len(",".join(origins)) > CODE_BROWSER_MAX_ORIGINS_CHARS:
        raise ValueError("ice_config_invalid")
    return {"origins": origins, **({"sessions": True} if "sessions" in value else {})}


def _run_file(cfg, name):
    run = os.path.realpath(cfg.runDir)
    data = os.path.realpath(cfg.dataMount)
    if run == data or run.startswith(data.rstrip("/") + "/"):
        raise Refused("relay_config_not_on_tmpfs", run)    # credentials never on the data volume
    return os.path.join(run, name)


def _write_private_atomic(path, data):
    tmp = f"{path}.tmp-{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


# ------------------------------------------------------------------ staged browser sidecar
# The staging Profile Builder reaches the desktop's own browser sidecar only through the edge's
# fixed signed route (edge.py `_browser_observe`). Each desktop boot gets a fresh random
# capability: the sidecar's env holds it, a runDir (tmpfs, 0600) copy lets the edge present it, and
# nothing else ever sees it. Only a desktop whose app origin is the staging app gets one and the
# staging origin: the pool record's appOrigin when the host is a pool host, else the baked enrollUrl
# (the origin each enrolls with). Any other spec empties the env and removes the copy, so the
# sidecar keeps its profile and control gates shut and the edge has nothing to present.
BROWSER_CAPABILITY = "desktop-browser-capability"
BROWSER_STAGE_APP_HOST = "os-staging.ezil.work"
BROWSER_STAGE_ORIGIN = "https://universe-staging.ezil.work"
BROWSER_CAPABILITY_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
BROWSER_ENV_OFF = {"EZIL_WORKER_BROWSER_MCP_TOKEN": "", "EZIL_BROWSER_TEST_ALLOWED_ORIGINS": "",
                   "EZIL_WORKER_BROWSER_CONTROL": "", "EZIL_CODE_BROWSER_MCP": "", "EZIL_CODE_BROWSER_SESSIONS": ""}


def browser_stage_app(url):
    """True only for https://os-staging.ezil.work (an origin, or a URL below it)."""
    try:
        parsed = urlsplit(url)
        return (parsed.scheme == "https" and parsed.netloc == BROWSER_STAGE_APP_HOST
                and not parsed.query and not parsed.fragment)
    except (TypeError, ValueError, AttributeError):
        return False


def browser_env(cfg, app_origin=None, staged=True, code_browser=None):
    """The sidecar env for this boot. Writes (or, off staging, removes) the edge's runDir copy.
    code_browser: the validated pushed `codeBrowser` ({"origins": [...]}, staging origin first), or
    None. Only a staged desktop on the staging app turns Code's in-desktop Browser tool on with it."""
    path = _run_file(cfg, BROWSER_CAPABILITY)
    if not staged or not browser_stage_app(app_origin or cfg.get("enrollUrl")):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        return dict(BROWSER_ENV_OFF)
    token = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
    _write_private_atomic(path, token.encode())
    # No EZIL_WORKER_BROWSER_CONTROL: the generic read/navigate/click/type surface stays closed on AWS.
    env = {**BROWSER_ENV_OFF, "EZIL_WORKER_BROWSER_MCP_TOKEN": token, "EZIL_BROWSER_TEST_ALLOWED_ORIGINS": BROWSER_STAGE_ORIGIN}
    if code_browser is not None:
        env.update(EZIL_CODE_BROWSER_MCP="on", EZIL_BROWSER_TEST_ALLOWED_ORIGINS=",".join(code_browser["origins"]))
        if code_browser.get("sessions") is True:
            env["EZIL_CODE_BROWSER_SESSIONS"] = "on"
    return env


def read_browser_capability(cfg):
    """This boot's capability, or None (no staged desktop spec on this host, or malformed)."""
    try:
        with open(_run_file(cfg, BROWSER_CAPABILITY), "rb") as f:
            token = f.read(64).decode("ascii")
    except (OSError, UnicodeDecodeError):
        return None
    return token if BROWSER_CAPABILITY_RE.fullmatch(token) else None


def write_desktop_config(cfg, c):
    _write_private_atomic(_run_file(cfg, DESKTOP_CONFIG), json.dumps(c, separators=(",", ":")).encode())


def read_desktop_config(cfg, now_ms):
    """The stored config if still valid at now_ms (unexpired by the 60 s margin), else None."""
    try:
        with open(_run_file(cfg, DESKTOP_CONFIG), encoding="utf-8") as f:
            return validate_desktop_config(json.load(f), now_ms)
    except (OSError, ValueError, Refused):
        return None


def wait_desktop_config(cfg, timeout, poll=0.25, clock=time.time, sleep=time.sleep):
    """Bounded: the config, or None after `timeout` seconds (the desktop then starts without
    a relay, reports ice_missing, and the Worker's next push schedules a restart)."""
    deadline = clock() + max(0.0, float(timeout))
    while True:
        c = read_desktop_config(cfg, int(clock() * 1000))
        if c is not None or clock() >= deadline:
            return c
        sleep(min(poll, max(0.0, deadline - clock())))


def write_ice_state(cfg, state, expires_at=None):
    _write_private_atomic(_run_file(cfg, ICE_STATE), json.dumps({"ice": state, "expiresAt": expires_at}).encode())


def read_ice_state(cfg):
    """applied | missing (how the current desktop was started) | none."""
    try:
        with open(_run_file(cfg, ICE_STATE), encoding="utf-8") as f:
            s = json.load(f).get("ice")
        return s if s in ("applied", "missing") else "none"
    except (OSError, ValueError, AttributeError, Refused):
        return "none"


def ai_configured(cfg, key="configured"):
    try:
        with open(_run_file(cfg, AI_STATE), encoding="utf-8") as f:
            return json.load(f).get(key) is True
    except (OSError, ValueError, AttributeError, Refused):
        return False


def host_boot_id():
    # Host kernel boot identity, never a value read from the desktop/container.
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as f:
        return f.read().strip()


def relay_env(c):
    """The container env for a relay config: exactly Cloudflare's neko ICE env (frontend and
    backend JSON, ICE-lite off, trickle on, initial relay expiry), NAT1TO1 pinned to the
    container's own address (no public-IP lookup, nothing public advertised as a host
    candidate), and the derived neko credentials."""
    return {
        "NEKO_WEBRTC_ICESERVERS_FRONTEND": json.dumps(c["frontend"], separators=(",", ":")),
        "NEKO_WEBRTC_ICESERVERS_BACKEND": json.dumps(c["backend"], separators=(",", ":")),
        "NEKO_WEBRTC_ICELITE": "false",
        "NEKO_WEBRTC_ICETRICKLE": "true",
        "NEKO_WEBRTC_NAT1TO1": CT_IP,
        "EZIL_RELAY_EXPIRES_AT": str(c["expiresAt"]),
        "NEKO_MEMBER_MULTIUSER_USER_PASSWORD": c["neko"]["user"],
        "NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD": c["neko"]["admin"],
        # Legacy mode overrides the V3 keys; match the CF launch env.
        "NEKO_PASSWORD": c["neko"]["user"],
        "NEKO_PASSWORD_ADMIN": c["neko"]["admin"],
    }


def set_env(env, values):
    """env (list of K=V) with every key in `values` set exactly once."""
    out = [e for e in env if e.split("=", 1)[0] not in values]
    return out + [f"{k}={v}" for k, v in values.items()]


def with_history(env):
    """env (list of K=V) with PROMPT_COMMAND running `history -a` first; an existing
    PROMPT_COMMAND (e.g. from the image) is kept after it."""
    out, existing = [], None
    for e in env:
        if e.startswith("PROMPT_COMMAND="):
            existing = e.split("=", 1)[1]
        else:
            out.append(e)
    if existing and "history -a" in existing:
        pc = existing
    else:
        pc = HISTORY_PROMPT + (f"; {existing}" if existing else "")
    return out + [f"PROMPT_COMMAND={pc}"]


def merged(cfg):
    return os.path.join(cfg.runDir, "rootfs")


# ------------------------------------------------------------------ host-clean
def read_stop_record(cfg):
    """The previous stop's record from the data root, or None. Host-written, but read
    no-follow, size-bounded and reduced to known fields like any volume content."""
    try:
        root = os.open(cfg.dataMount, DIR_FLAGS)
    except OSError:
        return None
    try:
        try:
            st = os.stat(STOP_RECORD, dir_fd=root, follow_symlinks=False)
        except FileNotFoundError:
            return None
        raw = read_regular_at(root, STOP_RECORD, st, limit=4096)
    finally:
        os.close(root)
    try:
        d = json.loads(raw) if raw is not None else None
    except ValueError:
        d = None
    if not isinstance(d, dict):
        return {"outcome": "unreadable"}
    out = {k: d[k] for k in ("outcome", "reason", "at", "generation", "leaseEpoch")
           if isinstance(d.get(k), (str, int)) and not isinstance(d.get(k), bool)}
    if out.get("outcome") not in ("clean", "killed", "absent"):
        out["outcome"] = "unreadable"
    if "reason" in out:
        out["reason"] = str(out["reason"])[:128]
    return out


def host_clean(cfg):
    """R15 + §3a.1: no-follow clearing of legacy upper/tmp and upper/run (tmpfs now, so
    normally empty) and the Chrome Singleton* entries. Runs only after the guard. Also
    reports how the previous stop ended (lastStop), so an unclean stop is in the boot log."""
    out = {"lastStop": read_stop_record(cfg), "singletons": remove_singletons(cfg.dataMount)}
    for d in ("tmp", "run"):
        try:
            out[d] = clear_dir(cfg.dataMount, "root/upper/" + d)
        except Refused as e:
            if "No such file" in str(e):
                out[d] = 0
            else:
                raise
    return out


# --------------------------------------------------------------------- overlay
def overlay_mount(cfg, lower=None):
    lower = lower or cfgmod.lower_dir(cfg, cfgmod.host_digest(cfg))
    if not os.path.isdir(os.path.join(lower, "usr")):
        raise Refused("lower_missing", lower)
    m = merged(cfg)
    os.makedirs(m, mode=0o755, exist_ok=True)
    if subprocess.run(["mountpoint", "-q", m]).returncode == 0:
        subprocess.run(["umount", m], check=True)
    up = os.path.join(cfg.dataMount, "root")
    subprocess.run(["mount", "-t", "overlay", "ezil-rootfs", "-o",
                    f"nodev,lowerdir={lower},upperdir={up}/upper,workdir={up}/work,{OVL_OPTS}", m], check=True)
    canary.probe(cfg, "boot")
    return m


def overlay_umount(cfg):
    m = merged(cfg)
    if subprocess.run(["mountpoint", "-q", m]).returncode == 0:
        subprocess.run(["umount", m], check=True)


# ----------------------------------------------------------------------- netns
HOST_IP, CT_IP = "10.200.0.1", "10.200.0.2"
HOST_IF, CT_IF = "ezh0", "ezc0"
# Destinations the container may never reach (R5, §3a): all link-local (instance
# metadata and everything else in 169.254/16), RFC1918 (the VPC and its peers), CGNAT,
# "this network", multicast and reserved. The VPC CIDR is added when configured.
BLOCKED = ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
           "0.0.0.0/8", "224.0.0.0/4", "240.0.0.0/4"]
CHAINS = {("iptables", "filter", "EZIL-CT-FWD"): ("FORWARD", "-I"),
          ("iptables", "filter", "EZIL-CT-IN"): ("INPUT", "-I"),
          ("iptables", "nat", "EZIL-CT-NAT"): ("POSTROUTING", "-A"),
          # IPv6 is disabled on both veth ends; these drops are the belt-and-braces layer
          ("ip6tables", "filter", "EZIL-CT-FWD6"): ("FORWARD", "-I"),
          ("ip6tables", "filter", "EZIL-CT-IN6"): ("INPUT", "-I")}


def _hostns(cfg):
    """Command prefix for the HOST network namespace. Production: [] (the real host).
    Tests set cfg.hostNetns to a disposable namespace so veth-nat is exercised without
    touching the shared machine's networking; if that namespace is missing the command
    fails instead of falling back to the real host."""
    return ["ip", "netns", "exec", cfg["hostNetns"]] if cfg.get("hostNetns") else []


def _run(cfg, argv, check=True, host=True):
    return subprocess.run((_hostns(cfg) if host else []) + argv, check=check, capture_output=True, text=True)


def desired_rules(cfg):
    # anti-spoof first: the container may only send from its own address
    fwd = [["-i", HOST_IF, "!", "-s", f"{CT_IP}/32", "-j", "DROP"]]
    fwd += [["-i", HOST_IF, "-d", net, "-j", "DROP"] for net in BLOCKED + ([cfg["vpcCidr"]] if cfg.get("vpcCidr") else [])]
    fwd += [["-i", HOST_IF, "-j", "ACCEPT"],
            ["-o", HOST_IF, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"],
            ["-o", HOST_IF, "-j", "DROP"]]
    inp = [["-i", HOST_IF, "!", "-s", f"{CT_IP}/32", "-j", "DROP"],
           ["-i", HOST_IF, "-d", f"{HOST_IP}/32", "-p", "udp", "--dport", "53", "-j", "ACCEPT"],
           ["-i", HOST_IF, "-d", f"{HOST_IP}/32", "-p", "tcp", "--dport", "53", "-j", "ACCEPT"],
           ["-i", HOST_IF, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"],
           ["-i", HOST_IF, "-j", "DROP"]]
    nat = [["-s", f"{CT_IP}/32", "!", "-o", HOST_IF, "-j", "MASQUERADE"]]
    fwd6 = [["-i", HOST_IF, "-j", "DROP"], ["-o", HOST_IF, "-j", "DROP"]]
    in6 = [["-i", HOST_IF, "-j", "DROP"]]
    return {("iptables", "filter", "EZIL-CT-FWD"): fwd, ("iptables", "filter", "EZIL-CT-IN"): inp,
            ("iptables", "nat", "EZIL-CT-NAT"): nat,
            ("ip6tables", "filter", "EZIL-CT-FWD6"): fwd6, ("ip6tables", "filter", "EZIL-CT-IN6"): in6}


def _rule_lines(listing, src, dst):
    """The `-A <src> ...` lines of an `-S` listing, renamed to chain dst, in order."""
    out = []
    for line in listing.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "-A" and parts[1] == src:
            out.append(" ".join(["-A", dst] + parts[2:]))
    return out


def _canonical(cfg, tool, table, chain, rules):
    """The exact `-S` lines iptables prints for `rules`, in order. iptables reorders
    options and adds implicit matches (`-p udp` gains `-m udp`), so the comparison form
    comes from iptables itself: the rules are built in an UNREFERENCED scratch chain (no
    packet can reach it), listed, and the scratch chain is removed again."""
    scratch = chain + "-C"
    _run(cfg, [tool, "-w", "-t", table, "-F", scratch], check=False)
    _run(cfg, [tool, "-w", "-t", table, "-X", scratch], check=False)
    _run(cfg, [tool, "-w", "-t", table, "-N", scratch])
    try:
        for r in rules:
            _run(cfg, [tool, "-w", "-t", table, "-A", scratch] + r)
        listing = _run(cfg, [tool, "-w", "-t", table, "-S", scratch]).stdout
    finally:
        _run(cfg, [tool, "-w", "-t", table, "-F", scratch], check=False)
        _run(cfg, [tool, "-w", "-t", table, "-X", scratch], check=False)
    return _rule_lines(listing, scratch, chain)


def _chain_ok(cfg, tool, table, chain, rules):
    listing = _run(cfg, [tool, "-w", "-t", table, "-S", chain], check=False)
    if listing.returncode != 0:
        return False
    # ORDER matters: an ACCEPT moved ahead of the drops keeps every rule present but
    # opens the metadata/private/spoof holes. Compare the ordered listing exactly.
    if _rule_lines(listing.stdout, chain, chain) != _canonical(cfg, tool, table, chain, rules):
        return False
    parent, how = CHAINS[(tool, table, chain)]
    lines = _run(cfg, [tool, "-w", "-t", table, "-S", parent], check=False).stdout.splitlines()
    jumps = [i for i, l in enumerate(lines) if l.split()[-2:] == ["-j", chain]]
    if len(jumps) != 1:
        return False
    # filter jumps must come first (line 0 is the -P policy), ahead of anything that accepts
    return how != "-I" or jumps[0] == 1


def host_if_ipv6_off(cfg):
    r = _run(cfg, ["sysctl", "-n", f"net.ipv6.conf.{HOST_IF}.disable_ipv6"], check=False)
    return r.returncode == 0 and r.stdout.strip() == "1"


def rules_ok(cfg):
    """The drift check: every chain exactly as desired AND IPv6 off on the host veth end."""
    return host_if_ipv6_off(cfg) and all(_chain_ok(cfg, tool, t, c, r) for (tool, t, c), r in desired_rules(cfg).items())


def ensure_rules(cfg):
    """Idempotent: a chain already exactly as desired is left alone; otherwise a fresh
    chain is built and swapped in behind the parent jump (no window without rules)."""
    changed = []
    if not host_if_ipv6_off(cfg):
        _run(cfg, ["sysctl", "-q", "-w", f"net.ipv6.conf.{HOST_IF}.disable_ipv6=1"])
        changed.append(f"{HOST_IF}.disable_ipv6")
    for (tool, table, chain), rules in desired_rules(cfg).items():
        if _chain_ok(cfg, tool, table, chain, rules):
            continue
        parent, how = CHAINS[(tool, table, chain)]
        tmp = chain + "-N"
        _run(cfg, [tool, "-w", "-t", table, "-F", tmp], check=False)
        _run(cfg, [tool, "-w", "-t", table, "-X", tmp], check=False)
        _run(cfg, [tool, "-w", "-t", table, "-N", tmp])
        for r in rules:
            _run(cfg, [tool, "-w", "-t", table, "-A", tmp] + r)
        _run(cfg, [tool, "-w", "-t", table, how, parent] + (["1"] if how == "-I" else []) + ["-j", tmp])
        while _run(cfg, [tool, "-w", "-t", table, "-D", parent, "-j", chain], check=False).returncode == 0:
            pass
        _run(cfg, [tool, "-w", "-t", table, "-F", chain], check=False)
        _run(cfg, [tool, "-w", "-t", table, "-X", chain], check=False)
        _run(cfg, [tool, "-w", "-t", table, "-E", tmp, chain])
        changed.append(chain)
    if not rules_ok(cfg):
        raise Refused("network_rules_not_applied")
    return changed


def netns_up(cfg):
    """networkMode none: loopback only (= docker --network none).
    networkMode veth-nat: veth pair to the host, default route via the host, NAT out,
    IPv6 off in the container, DNS only to the host resolver at HOST_IP:53, and the
    BLOCKED destinations dropped (ensure_rules)."""
    names = subprocess.run(["ip", "netns", "list"], capture_output=True, text=True).stdout.split()
    if cfg.netnsName not in names:
        subprocess.run(["ip", "netns", "add", cfg.netnsName], check=True)
    subprocess.run(["ip", "-n", cfg.netnsName, "link", "set", "lo", "up"], check=True)
    if cfg.networkMode == "none":
        return
    if cfg.networkMode != "veth-nat":
        raise Refused("network_mode_unknown", cfg.networkMode)
    ns = cfg.netnsName
    if _run(cfg, ["ip", "link", "show", HOST_IF], check=False).returncode != 0:
        _run(cfg, ["ip", "link", "add", HOST_IF, "type", "veth", "peer", "name", CT_IF, "netns", ns])
    # no IPv6 on the host end, set BEFORE the link comes up (so no link-local address exists)
    _run(cfg, ["sysctl", "-q", "-w", f"net.ipv6.conf.{HOST_IF}.disable_ipv6=1"])
    _run(cfg, ["ip", "addr", "replace", f"{HOST_IP}/30", "dev", HOST_IF])
    _run(cfg, ["ip", "link", "set", HOST_IF, "up"])
    subprocess.run(["ip", "-n", ns, "addr", "replace", f"{CT_IP}/30", "dev", CT_IF], check=True)
    subprocess.run(["ip", "-n", ns, "link", "set", CT_IF, "up"], check=True)
    subprocess.run(["ip", "-n", ns, "route", "replace", "default", "via", HOST_IP], check=True)
    for k in ("all", "default", CT_IF, "lo"):
        subprocess.run(["ip", "netns", "exec", ns, "sysctl", "-q", "-w", f"net.ipv6.conf.{k}.disable_ipv6=1"], check=True)
    _run(cfg, ["sysctl", "-q", "-w", "net.ipv4.ip_forward=1"])
    ensure_rules(cfg)


def netns_down(cfg):
    names = subprocess.run(["ip", "netns", "list"], capture_output=True, text=True).stdout.split()
    if cfg.netnsName in names:
        # removes the veth pair too (once nothing else holds the namespace)
        r = subprocess.run(["ip", "netns", "delete", cfg.netnsName], capture_output=True, text=True)
        if r.returncode != 0:
            raise Refused("netns_delete_failed", f"{cfg.netnsName}: {r.stderr.strip()[:200]}")


# ------------------------------------------------------------------------ spec
def host_limits(cfg):
    """OCI quota and memory bytes, sized from the host at spec creation."""
    reserve = cfg.hostMemoryReserveMiB
    if not isinstance(reserve, int) or isinstance(reserve, bool) or reserve < 0:
        raise Refused("host_memory_reserve_invalid", "hostMemoryReserveMiB must be a nonnegative integer")
    try:
        with open(cfg.meminfoFile, encoding="ascii") as f:
            total = re.search(r"^MemTotal:\s+([0-9]+)[ \t]+kB[ \t]*$", f.read(), re.MULTILINE)
    except (OSError, UnicodeError) as e:
        raise Refused("host_memory_unreadable", cfg.meminfoFile) from e
    if total is None or int(total[1]) <= 0:
        raise Refused("host_memory_unreadable", "MemTotal must be positive, in kB")
    memory = int(total[1]) * 1024 - reserve * 1024**2
    if memory < 1024**3:
        raise Refused("host_memory_insufficient",
                      f"MemTotal minus reserve is {memory} bytes; at least 1 GiB required")
    try:
        cpus = os.sysconf("SC_NPROCESSORS_ONLN")
    except (OSError, ValueError) as e:
        raise Refused("host_cpu_unreadable") from e
    if not isinstance(cpus, int) or isinstance(cpus, bool) or cpus < 1:
        raise Refused("host_cpu_unreadable")
    return cpus * 100000, memory


def _hosts_file(host):
    return f"127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n127.0.1.1\t{host}\n"


PANEL_CONTAINER_DIR = "/run/ezil/claude-panel"      # panel_channel.CONTAINER_DIR (parity-tested)
CODEX_PANEL_CONTAINER_DIR = "/run/ezil/codex-panel"  # panel_channel.CODEX_CONTAINER_DIR, the wrapper's (parity-tested)
PANEL_BIND_OPTIONS = ["ro", "nosuid", "nodev", "noexec"]


def _boot_id():
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as f:
        return f.read().strip()


def panel_socket_bind(cfg, lease, boot_id=None, area="panel"):
    """(host dir, guest dir, options) of this boot's panel socket directory, created 0711 and
    root-owned on runDir (tmpfs) so the bind source exists before the container starts.
    area="codex-panel": the managed Codex panel's own directory, at CODEX_PANEL_CONTAINER_DIR."""
    from .panel_channel import socket_dir_for
    d = socket_dir_for(cfg.runDir, lease["computerId"], lease["generation"], boot_id or _boot_id(), area)
    os.makedirs(d, mode=0o711, exist_ok=True)
    os.chmod(d, 0o711)
    return d, (CODEX_PANEL_CONTAINER_DIR if area == "codex-panel" else PANEL_CONTAINER_DIR), list(PANEL_BIND_OPTIONS)


def build_spec(cfg, lease, mode="desktop", extra_binds=(), desktop_config=None, app_origin=None):
    """desktop_config: a validated relay config (relay mode) puts Cloudflare's neko ICE env
    and the derived neko credentials in place of local mode's direct-connect settings and
    per-boot random passwords. app_origin: a pool host's app (pool.app_origin); None = the
    baked enrollUrl's."""
    cpu_quota, memory_limit = host_limits(cfg)
    with open(cfg.imageConfigFile, encoding="utf-8") as f:
        image = json.load(f)
    host = f"ezil-gen-{lease['generation']}-e{lease['leaseEpoch']}"
    gen_dir = os.path.join(cfg.runDir, "gen")
    os.makedirs(gen_dir, mode=0o755, exist_ok=True)
    files = {"hostname": host + "\n",
             "hosts": _hosts_file(host),
             "resolv.conf": "# managed by ezil-host-agent\n" + (f"nameserver {HOST_IP}\n" if cfg.networkMode == "veth-nat" else ""),
             "ezil-history.sh": HISTORY_PROFILE}
    for n, body in files.items():
        with open(os.path.join(gen_dir, n), "w") as f:
            f.write(body)
    pw = lambda: base64.urlsafe_b64encode(secrets.token_bytes(18)).decode().rstrip("=")  # noqa: E731
    env = with_history(list(image["Env"]) + [
        "HOME=/root", f"HOSTNAME={host}", "DESKTOP_MODE=neko", "NEKO_SCREEN=1920x1080x24",
        f"NEKO_MEMBER_MULTIUSER_USER_PASSWORD={pw()}", f"NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD={pw()}",
        "NEKO_SESSION_IMPLICIT_HOSTING=true", "NEKO_WEBRTC_UDPMUX=52100", "NEKO_WEBRTC_TCPMUX=52100",
        "NEKO_WEBRTC_NAT1TO1=127.0.0.1", "NEKO_WEBRTC_ICELITE=true", "EZIL_WORKSPACE_ROOT=/workspace",
    ] + [f"{k}={v}" for k, v in PROFILE_ENV.items()])
    if desktop_config is not None:
        env = set_env(env, relay_env(desktop_config))
    # Always override image defaults. Only the authenticated host control config may
    # supply these; neither the lease nor the desktop filesystem is a token source.
    ai = desktop_config.get("ai") if desktop_config is not None else None
    env = set_env(env, {"EZIL_AI_BASE_URL": ai["baseUrl"] if ai else "",
                        "EZIL_AI_PROXY_TOKEN": ai["proxyToken"] if ai else "",
                        "EZIL_EDITOR_BRIDGE_TOKEN": ai.get("editorToken", "") if ai else "",
                        "EZIL_PROFILE_EDITOR_BOOT_TOKEN": ai.get("profileEditorToken", "") if ai else ""})
    # Only a computer's own desktop: never a pool host's disposable warm desktop (no computerId).
    code_browser = desktop_config.get("codeBrowser") if desktop_config is not None else None
    env = set_env(env, browser_env(cfg, app_origin, staged=mode == "desktop" and "computerId" in lease,
                                   code_browser=code_browser))
    code_browser_on = "EZIL_CODE_BROWSER_MCP=on" in env     # set_env keeps exactly one entry per key
    args = (["/bin/bash", "-c", "DESKTOP_MODE=neko bash /usr/local/bin/start-desktop.sh"] if mode == "desktop"
            else ["/bin/sleep", "infinity"])
    dm = cfg.dataMount

    def bind(src, dst, opts):
        return {"destination": dst, "type": "bind", "source": src, "options": ["rbind"] + opts}
    with open(cfg.seccompProfile, encoding="utf-8") as f:
        seccomp = json.load(f)
    seccomp.pop("_comment", None)
    mounts = [
        {"destination": "/proc", "type": "proc", "source": "proc"},
        {"destination": "/dev", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "strictatime", "mode=755", "size=65536k"]},
        {"destination": "/dev/pts", "type": "devpts", "source": "devpts",
         "options": ["nosuid", "noexec", "newinstance", "ptmxmode=0666", "mode=0620", "gid=5"]},
        {"destination": "/dev/shm", "type": "tmpfs", "source": "shm", "options": ["nosuid", "noexec", "nodev", "mode=1777", "size=67108864"]},
        {"destination": "/dev/mqueue", "type": "mqueue", "source": "mqueue", "options": ["nosuid", "noexec", "nodev"]},
        {"destination": "/sys", "type": "sysfs", "source": "sysfs", "options": ["nosuid", "noexec", "nodev", "ro"]},
        {"destination": "/sys/fs/cgroup", "type": "cgroup", "source": "cgroup", "options": ["nosuid", "noexec", "nodev", "relatime", "ro"]},
        {"destination": "/tmp", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "nodev", "mode=1777", "size=1073741824"]},
        {"destination": "/run", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "nodev", "mode=755", "size=268435456"]},
        bind(f"{dm}/workspace", "/workspace", ["rw", "nosuid", "nodev"]),
        bind(f"{dm}/profiles", "/var/lib/ezil-profiles", ["rw", "nosuid", "nodev", "noexec"]),
        bind(f"{gen_dir}/hosts", "/etc/hosts", ["ro"]),
        bind(f"{gen_dir}/hostname", "/etc/hostname", ["ro"]),
        bind(f"{gen_dir}/resolv.conf", "/etc/resolv.conf", ["ro"]),
        bind(f"{gen_dir}/ezil-history.sh", "/etc/profile.d/ezil-history.sh", ["ro"]),
    ] + [bind(s, d, o) for s, d, o in extra_binds]
    # A computer's own desktop only (never a pool host's warm desktop): the host-verified
    # official Claude Code CLI, read-only, outside the noexec profiles bind (vendor_cli.py),
    # and the official Codex extension's native tree, read-only over its own folder
    # (vendor_codex.py; listed after the profiles bind so it mounts on top of it).
    if mode == "desktop" and "computerId" in lease:
        mounts += [bind(s, d, o) for s, d, o in vendor_cli.provision(cfg, lease) + vendor_codex.provision(cfg, lease)]
        # Opted-in hosts only (agent.json claudePanel): this boot's managed Claude Code panel
        # socket directory, read-only. It stays empty, and the extension runs the user's own
        # CLI, until the panel step serves a socket for a live owner intent (panel_service.py).
        if isinstance(cfg.get("claudePanel"), dict):
            mounts.append(bind(*panel_socket_bind(cfg, lease)))
        # Opted-in hosts only (agent.json codexPanel): the managed Codex panel's own socket directory, the same
        # way. Empty until the codex-panel step serves a socket for a live ci1 intent (codex_service.py), so the
        # Codex wrapper runs the user's own codex.
        if isinstance(cfg.get("codexPanel"), dict):
            mounts.append(bind(*panel_socket_bind(cfg, lease, area="codex-panel")))
    spec = {
        "ociVersion": "1.2.0",
        "process": {
            "terminal": False, "user": {"uid": 0, "gid": 0}, "args": args, "env": env,
            "cwd": image.get("WorkingDir") or "/",
            "capabilities": {"bounding": CAPS, "effective": CAPS, "permitted": CAPS},
            "rlimits": [{"type": "RLIMIT_NOFILE", "hard": 1048576, "soft": 1048576}],
            "noNewPrivileges": True,
            "apparmorProfile": cfg.apparmorProfile,
        },
        "root": {"path": merged(cfg), "readonly": False},
        "hostname": host,
        "mounts": mounts,
        "linux": {
            "namespaces": [{"type": "pid"}, {"type": "ipc"}, {"type": "uts"}, {"type": "mount"}, {"type": "cgroup"},
                           {"type": "network", "path": f"/var/run/netns/{cfg.netnsName}"}],
            "cgroupsPath": cfg.cgroupsPath,
            "resources": {"cpu": {"quota": cpu_quota, "period": 100000}, "memory": {"limit": memory_limit},
                          "pids": {"limit": cfg.pidsLimit}, "devices": [{"allow": False, "access": "rwm"}]},
            "seccomp": seccomp,
            "maskedPaths": ["/proc/acpi", "/proc/asound", "/proc/kcore", "/proc/keys", "/proc/latency_stats",
                            "/proc/timer_list", "/proc/timer_stats", "/proc/sched_debug", "/proc/scsi",
                            "/sys/firmware", "/sys/devices/virtual/powercap"],
            "readonlyPaths": ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
        },
    }
    bundle = _run_file(cfg, "bundle")
    os.makedirs(bundle, mode=0o700, exist_ok=True)
    _write_private_atomic(os.path.join(bundle, "config.json"), json.dumps(spec, indent=1).encode())
    _write_private_atomic(_run_file(cfg, AI_STATE), json.dumps(
        {"configured": bool(ai), "profileEditor": bool(ai and ai.get("profileEditorToken")),
         "codeBrowser": code_browser_on, "codeBrowserSessions": "EZIL_CODE_BROWSER_SESSIONS=on" in env}).encode())
    return bundle


# ---------------------------------------------------------------- export spec
# Reverse move export (REVERSE-MOVE-CONTRACT §2.5 step 4; export.py runs it). The Worker's own
# snapshot codec, committed next to the agent (ami/sync-codec.py; test_codec_parity).
EXPORT_CONTAINER_ID = "ezil-export"
EXPORT_CODEC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "workspace-snapshot-script.py")
EXPORT_UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# Mount destinations that must already exist in the lower: runc creates a missing one inside the
# root BEFORE it remounts the root read-only, which here would write into the shared promoted
# lower (the desktop overlay's lowerdir). Checked at bake time too (ami/validate-lowers.py).
EXPORT_LOWER_DIRS = ("proc", "dev", "tmp", "workspace")
EXPORT_LOWER_FILES = ("etc/hosts", "etc/hostname")


def check_export_lower(lower):
    """Refused unless every export mount destination exists in the lower as a real directory
    or regular file (no-follow)."""
    for rel in EXPORT_LOWER_DIRS:
        try:
            os.close(open_dir_below(lower, rel))
        except (Refused, OSError):
            raise Refused("export_lower_mountpoint_missing", rel)
    for rel in EXPORT_LOWER_FILES:
        parent, leaf = rel.rsplit("/", 1)
        try:
            fd = open_dir_below(lower, parent)
        except (Refused, OSError):
            raise Refused("export_lower_mountpoint_missing", rel)
        try:
            ok = stat.S_ISREG(os.stat(leaf, dir_fd=fd, follow_symlinks=False).st_mode)
        except OSError:
            ok = False
        finally:
            os.close(fd)
        if not ok:
            raise Refused("export_lower_mountpoint_missing", rel)


def build_export_spec(cfg, lease, export_dir):
    """A throwaway container that runs the codec's `export-capture` over the user's /workspace.
    Never build_spec's: that root is the merged overlay (the user's AWS upper would execute), its
    /tmp is a 1 GiB RAM tmpfs, its /workspace and profiles binds are read-write and its network
    is the host-wide netns. Here:
      * root: the promoted lower, read-only;
      * /tmp: a bind of <export_dir>/tmp (root volume, empty, 0700), so the codec's own
        mkdir('/tmp/ezil-snapshot-<g>') works and its path assertion holds; nothing else at /tmp;
      * /workspace: <dataMount>/workspace, ro,nosuid,nodev,noexec; no profiles bind; of gen_dir
        only /etc/hosts and /etc/hostname, read-only;
      * network: a NEW namespace (loopback only), never cfg.networkMode's;
      * the desktop's caps, seccomp, AppArmor, noNewPrivileges, memory and pids limits.
    <export_dir> is stateDir/export/<importGeneration>. Returns the bundle (runDir, never the
    desktop's own: a desktop restart can never launch this spec)."""
    generation = os.path.basename(os.path.normpath(export_dir))
    if not EXPORT_UUID_RE.fullmatch(generation):
        raise Refused("export_dir_invalid", generation)
    lower = cfgmod.lower_dir(cfg, cfgmod.host_digest(cfg))
    check_export_lower(lower)
    tmp = os.path.join(export_dir, "tmp")
    try:
        os.close(os.open(tmp, DIR_FLAGS))
    except OSError:
        raise Refused("export_tmp_missing", tmp)
    cpu_quota, memory_limit = host_limits(cfg)
    host = f"ezil-gen-{lease['generation']}-e{lease['leaseEpoch']}"
    gen_dir = os.path.join(cfg.runDir, "gen")
    os.makedirs(gen_dir, mode=0o755, exist_ok=True)
    for n, body in (("hostname", host + "\n"), ("hosts", _hosts_file(host))):
        with open(os.path.join(gen_dir, n), "w") as f:
            f.write(body)
    with open(EXPORT_CODEC, encoding="utf-8") as f:
        codec = f.read()
    params = json.dumps({"op": "export-capture", "root": "/workspace", "work": f"/tmp/ezil-snapshot-{generation}"})

    def bind(src, dst, opts):
        return {"destination": dst, "type": "bind", "source": src, "options": ["bind"] + opts}
    with open(cfg.seccompProfile, encoding="utf-8") as f:
        seccomp = json.load(f)
    seccomp.pop("_comment", None)
    spec = {
        "ociVersion": "1.2.0",
        "process": {
            "terminal": False, "user": {"uid": 0, "gid": 0},
            "args": ["/usr/bin/python3", "-I", "-c", codec, params],
            "env": ["PATH=/usr/bin:/bin", "LANG=C.UTF-8"], "cwd": "/",
            "capabilities": {"bounding": CAPS, "effective": CAPS, "permitted": CAPS},
            "rlimits": [{"type": "RLIMIT_NOFILE", "hard": 1048576, "soft": 1048576}],
            "noNewPrivileges": True,
            "apparmorProfile": cfg.apparmorProfile,
        },
        "root": {"path": lower, "readonly": True},
        "hostname": host,
        "mounts": [
            {"destination": "/proc", "type": "proc", "source": "proc"},
            {"destination": "/dev", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "strictatime", "mode=755", "size=65536k"]},
            bind(tmp, "/tmp", ["rw", "nosuid", "nodev", "noexec"]),
            bind(f"{cfg.dataMount}/workspace", "/workspace", ["ro", "nosuid", "nodev", "noexec"]),
            bind(f"{gen_dir}/hosts", "/etc/hosts", ["ro"]),
            bind(f"{gen_dir}/hostname", "/etc/hostname", ["ro"]),
        ],
        "linux": {
            "namespaces": [{"type": "pid"}, {"type": "ipc"}, {"type": "uts"}, {"type": "mount"}, {"type": "cgroup"},
                           {"type": "network"}],
            "cgroupsPath": cfg.cgroupsPath + "-export",
            "resources": {"cpu": {"quota": cpu_quota, "period": 100000}, "memory": {"limit": memory_limit},
                          "pids": {"limit": cfg.pidsLimit}, "devices": [{"allow": False, "access": "rwm"}]},
            "seccomp": seccomp,
            "maskedPaths": ["/proc/acpi", "/proc/asound", "/proc/kcore", "/proc/keys", "/proc/latency_stats",
                            "/proc/timer_list", "/proc/timer_stats", "/proc/sched_debug", "/proc/scsi",
                            "/sys/firmware", "/sys/devices/virtual/powercap"],
            "readonlyPaths": ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
        },
    }
    bundle = _run_file(cfg, "export-bundle")
    os.makedirs(bundle, mode=0o700, exist_ok=True)
    _write_private_atomic(os.path.join(bundle, "config.json"), json.dumps(spec, indent=1).encode())
    return bundle


# ------------------------------------------------------------------------ runc
def runc(cfg, *args, **kw):
    return subprocess.run([cfg.runcBin, "--root", os.path.join(cfg.runDir, "runc"), "--systemd-cgroup", *args], **kw)


def state(cfg):
    r = runc(cfg, "state", cfg.containerId, capture_output=True, text=True)
    if r.returncode != 0:
        return "absent"
    return json.loads(r.stdout).get("status", "unknown")


def run(cfg, detach=False, log=None):
    """Foreground under systemd (Type=simple); detached in tests."""
    bundle = os.path.join(cfg.runDir, "bundle")
    if detach:
        with open(log or os.devnull, "ab") as lf:
            rc = runc(cfg, "run", "--detach", "--bundle", bundle, cfg.containerId,
                      stdin=subprocess.DEVNULL, stdout=lf, stderr=lf).returncode
        if rc == 0:
            canary.desktop_started(cfg)
        return rc
    os.execv(cfg.runcBin, [cfg.runcBin, "--root", os.path.join(cfg.runDir, "runc"), "--systemd-cgroup",
                           "run", "--bundle", bundle, cfg.containerId])


def _proc_shell_on_tty(pid):
    """(comm, tty_nr) of a host pid, or None."""
    try:
        with open(f"/proc/{pid}/comm") as f:
            comm = f.read().strip()
        with open(f"/proc/{pid}/stat") as f:
            fields = f.read().rsplit(")", 1)[1].split()
        return comm, int(fields[4])          # after "pid (comm)": state ppid pgrp session tty_nr
    except (OSError, IndexError, ValueError):
        return None


def container_pids(cfg):
    r = runc(cfg, "ps", "--format", "json", cfg.containerId, capture_output=True, text=True)
    if r.returncode != 0:
        return []
    try:
        pids = json.loads(r.stdout or "[]")
    except ValueError:
        return []
    return [p for p in pids if isinstance(p, int) and not isinstance(p, bool) and p > 1]


def _pid_ns(pid):
    """The pid namespace a host pid lives in (`pid:[<inode>]`), or None."""
    try:
        return os.readlink(f"/proc/{pid}/ns/pid")
    except OSError:
        return None


def container_scope(cfg):
    """The desktop container's pid namespace, read from its init (runc state .pid)."""
    r = runc(cfg, "state", cfg.containerId, capture_output=True, text=True)
    if r.returncode != 0:
        return None
    try:
        init = json.loads(r.stdout).get("pid")
    except ValueError:
        return None
    if not isinstance(init, int) or isinstance(init, bool) or init <= 1:
        return None
    return _pid_ns(init)


def hangup_shells(cfg, settle=HANGUP_SETTLE, pids=None, scope=None):
    """Before the stop, SIGHUP every terminal shell (bash/zsh on a tty) in the desktop:
    an interactive shell saves its history on SIGHUP — including a command that is still
    running — then exits, as when a terminal window closes. Returns how many were hung up.

    Identity: `runc ps` lists pids, then each is pinned with a pidfd. A pid could be
    recycled between the listing and pidfd_open, so membership is re-checked AFTER the pin:
    the process must be in the container's pid namespace (`scope`, from the container init),
    and the pidfd must still be alive after those /proc reads — a live pidfd target cannot
    have had its pid reused, so the reads described the pinned process. No scope (the
    container is gone) means nothing is signalled."""
    if pids is None:
        pids = container_pids(cfg)
    if scope is None:
        scope = container_scope(cfg)
    if scope is None:
        return 0
    sent = []
    for pid in pids:
        try:
            pfd = os.pidfd_open(pid)
        except OSError:
            continue
        try:
            info = _proc_shell_on_tty(pid)
            member = _pid_ns(pid) == scope
            if member and info and info[0] in HISTORY_SHELLS and info[1] != 0:
                signal.pidfd_send_signal(pfd, 0)      # still the pinned process (raises if gone)
                signal.pidfd_send_signal(pfd, signal.SIGHUP)
                sent.append(pfd)
                continue
        except OSError:
            pass
        os.close(pfd)
    deadline = time.time() + settle
    for pfd in sent:
        try:
            while time.time() < deadline:
                signal.pidfd_send_signal(pfd, 0)      # raises once the shell has exited
                time.sleep(0.1)
        except OSError:
            pass
        finally:
            os.close(pfd)
    return len(sent)


def stop(cfg, grace=10.0, kill=False):
    """Observe every stop path, after shells save history and before overlay teardown."""
    try:
        outcome = _stop(cfg, grace, kill)
    except Exception:
        canary.probe(cfg, "shutdown")
        canary.stopped(cfg, "error")
        raise
    canary.probe(cfg, "shutdown")
    canary.stopped(cfg, outcome)
    return outcome


def _stop(cfg, grace=10.0, kill=False):
    """Stop the desktop. Returns how it ended: 'absent' (nothing was running), 'clean'
    (exited after TERM within grace) or 'killed' (KILL was needed, or asked for). Only
    'clean' and 'absent' mean the guest had its chance to finish writing."""
    if state(cfg) == "absent":
        return "absent"
    if not kill:
        hangup_shells(cfg)
    runc(cfg, "kill", "--all", cfg.containerId, "KILL" if kill else "TERM", capture_output=True)
    deadline = time.time() + (0 if kill else grace)
    while time.time() < deadline and state(cfg) == "running":
        time.sleep(0.5)
    outcome = "killed" if kill or state(cfg) == "running" else "clean"
    runc(cfg, "kill", "--all", cfg.containerId, "KILL", capture_output=True)
    for _ in range(40):
        if state(cfg) != "running":
            break
        time.sleep(0.25)
    runc(cfg, "delete", "--force", cfg.containerId, capture_output=True)
    return outcome


def exec_(cfg, argv, **kw):
    return runc(cfg, "exec", cfg.containerId, *argv, **kw)


# ------------------------------------------------------------- open a loopback URL in the visible Chromium
# The Worker's AWS `POST /sandbox/:name/focus {app:'chromium', url}` (worker/src/aws-open-url.ts) delivers a
# canonical WHATWG href that its own twin of this check already accepted. Re-checked here with one anchored
# pattern over the string itself, never re-parsed: http/https, host exactly localhost | 127.0.0.1 | [::1], an
# explicit port 1024-65535 outside the desktop's control ports (3000 and 3002 are the owner's dev servers on
# AWS), then path, query and fragment from RFC 3986's printable set. Quotes, backticks, <>{}|^\, space,
# controls and non-ASCII are refused. The vectors are shared with the Worker (aws-open-url.vectors.json).
OPEN_URL_MAX = 2048
OPEN_URL_RESERVED_PORTS = frozenset((4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223, 47631))
_URL_SAFE = r"A-Za-z0-9\-._~!$&'()*+,;=:@%\[\]"     # [] stay literal in WHATWG paths/queries (?ids[]=1)
OPEN_URL_RE = re.compile(r"https?://(?:localhost|127\.0\.0\.1|\[::1\]):([1-9][0-9]{3,4})"
                         r"/(?!/)[" + _URL_SAFE + r"/]*"
                         r"(?:\?[" + _URL_SAFE + r"/?]*)?"
                         r"(?:#[" + _URL_SAFE + r"/?#]*)?")
# The browser's CDP, loopback inside the container (start-neko.sh EZIL_CDP_PORT); PUT since Chrome 111.
CDP_NEW_TAB = "http://127.0.0.1:9222/json/new?"
SWITCH_APP_BIN = "/usr/local/bin/neko-switch-app.sh"
STRICT_ENCODED_RE = re.compile(r"[A-Za-z0-9%._~-]+")
OPEN_URL_CURL_SECONDS = 2
OPEN_URL_OPEN_TIMEOUT = 4      # the runc exec around curl; the edge's agent socket waits at most 10 s
OPEN_URL_SWITCH_TIMEOUT = 3


def open_url_valid(url):
    if not isinstance(url, str) or not url.isascii() or len(url) > OPEN_URL_MAX:
        return False
    m = OPEN_URL_RE.fullmatch(url)
    if m is None:
        return False
    port = int(m.group(1))
    return 1024 <= port <= 65535 and port not in OPEN_URL_RESERVED_PORTS


def percent_encode_strict(value):
    """Every UTF-8 byte outside [A-Za-z0-9._~-] as %XX (worker/src/loopback-link.ts percentEncodeStrict)."""
    return "".join(chr(b) if (0x30 <= b <= 0x39 or 0x41 <= b <= 0x5a or 0x61 <= b <= 0x7a or b in b"-._~")
                   else f"%{b:02X}" for b in value.encode("utf-8"))


def open_url_argv(url):
    """(open, raise) argv for a checked URL; ValueError otherwise. Argv only: no shell ever sees the URL.
    curl -q first: HOME is on the guest's volume, so a guest ~/.curlrc must not apply."""
    if not open_url_valid(url):
        raise ValueError("open_url_invalid")
    encoded = percent_encode_strict(url)
    if not STRICT_ENCODED_RE.fullmatch(encoded):
        raise ValueError("open_url_invalid")
    return (["curl", "-q", "--fail", "--silent", "--max-time", str(OPEN_URL_CURL_SECONDS), "--noproxy", "127.0.0.1",
             "--output", "/dev/null", "--request", "PUT", CDP_NEW_TAB + encoded],
            [SWITCH_APP_BIN, "chromium"])


def open_url(cfg, url):
    """Open `url` in a new foreground tab of the running desktop's Chromium, then raise its window.
    {"ok": True} or {"ok": False, "error": open_url_invalid | browser_open_failed | focus_switch_failed}.
    Output is discarded, never returned: the caller sees a code only."""
    try:
        steps = zip(open_url_argv(url), (OPEN_URL_OPEN_TIMEOUT, OPEN_URL_SWITCH_TIMEOUT),
                    ("browser_open_failed", "focus_switch_failed"))
    except ValueError:
        return {"ok": False, "error": "open_url_invalid"}
    for argv, timeout, error in steps:
        try:
            r = exec_(cfg, argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                      timeout=timeout)
        except (OSError, subprocess.SubprocessError):
            return {"ok": False, "error": error}
        if r.returncode != 0:
            return {"ok": False, "error": error}
    return {"ok": True}
