"""Isolated runtime for the managed Claude Code panel's CLI: panel_channel's `launcher`.

The guest drives the CLI (its prompts and its permission answers), so the CLI and its tools
(Bash, Edit, Read, ...) must never run with the host's view or the host's network. Each launch
is its own runc throwaway container, built like desktop.build_export_spec:

  * root: the promoted lower (the desktop image the guest also runs), read-only;
  * /workspace: <dataMount>/workspace, rw,nosuid,nodev: the user's files, the tools' job;
  * /run: a tmpfs. Every other mount destination lives below it, so runc never creates a path
    in the shared lower:
      /run/ezil-panel/cli  = the host-verified official CLI copy (vendor_cli.store_dir:
                             host root volume, root 0755, pinned digest), ro,nosuid,nodev;
      /run/ezil-panel/home = the panel's HOME and CLAUDE_CONFIG_DIR, a host directory
                             (stateDir/claude-panel/<computer>/g<gen>/home, home_dir: RETAINED
                             panel history, see there) that is never bound into the desktop,
                             rw,nosuid,nodev,noexec;
  * /tmp a bounded tmpfs; /etc/hosts and /etc/hostname from the desktop's gen_dir, read-only;
  * network: the panel's own namespace (PANEL_NETNS), loopback only. The host creates the
    forwarder's listener INSIDE it (listen_in_netns), so 127.0.0.1:<port> there is the
    forwarder and nothing else is reachable: no internet, no host, no desktop, no OS proxy;
  * the desktop's capabilities, seccomp profile, AppArmor profile and noNewPrivileges, and its
    own cgroup (cgroupsPath + "-panel-<id>") with per-launch memory and pids limits;
  * argv and env exactly as panel_launch.build_command built them (never the guest's), cwd
    the guest's workspace folder only if it is /workspace or below it.

A launch has a unique container id and bundle. kill() is `runc kill <id> KILL`; after the
child exits, wait() runs `runc delete --force <id>` and removes the bundle.

The managed Codex panel runs in the same kind of runtime through another Profile
(codex_launch.RUNTIME): the verified Codex tree (vendor_codex: codex.vendor, rg, bwrap, ...)
read-only at /run/ezil-codex/bin, its managed CODEX_HOME at /run/ezil-codex/home, its OWN netns
(ezil-codex-panel: the Codex forwarder is its only network path, Claude's forwarder is not in it),
container ids ezil-codex-<12 hex>, bundles in runDir/codex-runtime and cgroups "-codex-<id>". So
neither panel's reaper, netns teardown or bundle cleanup ever touches the other's launches.
"""
import json
import os
import posixpath
import re
import shutil
import socket
import subprocess
import threading
import uuid
from dataclasses import dataclass
from typing import Callable

from . import config as cfgmod
from . import desktop, panel_launch, vendor_cli
from .fsops import Refused, open_dir_below

PANEL_NETNS = "ezil-panel"
RUNTIME_DIR = "/run/ezil-panel"
RUNTIME_CLI_DIR = f"{RUNTIME_DIR}/cli"
RUNTIME_CLI = f"{RUNTIME_CLI_DIR}/{vendor_cli.MEMBER}"
RUNTIME_HOME = f"{RUNTIME_DIR}/home"
RUNTIME_CONFIG_DIR = f"{RUNTIME_HOME}/.claude"
WORKSPACE = "/workspace"
# Mount destinations that must already exist in the lower (desktop.check_export_lower's, plus /run).
LOWER_DIRS = ("proc", "dev", "tmp", "workspace", "run")
DEFAULT_MEMORY_MIB = 1536
DEFAULT_PIDS = 512
TMP_BYTES = 256 << 20
CONTAINER_ID_RE = re.compile(r"ezil-panel-[0-9a-f]{12}")
MAX_CWD = 4096


def home_dir(cfg, computer_id, generation):
    """The panel's HOME on the host root volume: per computer and generation, never the data
    volume and never bound into the desktop.

    Retained panel history. Every managed launch for this computer and generation shares this
    one directory, across launches, owner intents (operations) and host boots. The official
    CLI keeps there what it keeps in any HOME: its conversation transcripts (prompts, replies
    and tool output, which can quote workspace files), the session files a `--resume <id>`
    reads, and its settings and state files. So:
      * a later managed launch on this computer can resume an earlier session by its id;
      * it is not the guest's own ~/.claude: the personal route (the user's own CLI in the
        desktop) neither sees nor writes it, and the managed CLI never sees the guest's;
      * it is not on the data volume, so a workspace export, snapshot or move does not carry
        it, and a new generation starts with an empty one;
      * nothing in this agent removes it: not an intent's expiry, a desktop stop or restart,
        or a generation change (unlike vendor_cli's copies, which _drop_others prunes). It
        goes only with the host root volume. A retention limit or owner-requested purge is
        not built (docs/MANAGED-CLAUDE-PANEL-PLAN.md: owner sign-off, history on the host)."""
    vendor_cli.store_dir(cfg, computer_id, generation)          # same id/generation checks
    return os.path.join(cfg.stateDir, "claude-panel", computer_id, f"g{generation}", "home")


@dataclass(frozen=True)
class Profile:
    """One managed CLI's runtime: argv[0] and HOME it must run with, the host directories bound for it, and the
    names that keep its launches apart from every other profile's."""
    container_prefix: str            # container ids "<prefix>-<12 hex>"; also the reaper's only match
    bundle_area: str                 # runDir/<bundle_area>/<12 hex>
    cgroup_tag: str                  # cgroupsPath + "-<tag>-<12 hex>"
    netns: str                       # /var/run/netns/<netns>
    cli: str
    home: str
    binds: Callable                  # (cfg, lease) -> [(host src, runtime dst, options), ...]
    home_dir: Callable               # (cfg, computer_id, generation) -> the host HOME dir created at launcher()

    @property
    def container_re(self):
        return re.compile(re.escape(self.container_prefix) + r"-[0-9a-f]{12}")


def _claude_binds(cfg, lease):
    computer_id, generation = lease.get("computerId"), lease.get("generation")
    return [(vendor_cli.store_dir(cfg, computer_id, generation), RUNTIME_CLI_DIR, list(vendor_cli.BIND_OPTIONS)),
            (home_dir(cfg, computer_id, generation), RUNTIME_HOME, ["rw", "nosuid", "nodev", "noexec"])]


CLAUDE = Profile(container_prefix="ezil-panel", bundle_area="panel-runtime", cgroup_tag="panel", netns=PANEL_NETNS,
                 cli=RUNTIME_CLI, home=RUNTIME_HOME, binds=lambda cfg, lease: _claude_binds(cfg, lease),
                 home_dir=lambda cfg, c, g: home_dir(cfg, c, g))


def check_lower(lower):
    """Refused unless every mount destination this spec needs exists in the lower."""
    desktop.check_export_lower(lower)
    for rel in LOWER_DIRS:
        try:
            os.close(open_dir_below(lower, rel))
        except (Refused, OSError):
            raise Refused("panel_lower_mountpoint_missing", rel)


def runtime_cwd(cwd):
    """The guest's workspace folder if it is /workspace or a normalised path below it, else
    /workspace. Checked as a string only: the runtime sees nothing but the lower (read-only),
    the workspace, its own home and tmpfs, so a symlink inside the workspace reaches nothing new."""
    if (isinstance(cwd, str) and 0 < len(cwd) <= MAX_CWD and cwd.isprintable()
            and posixpath.normpath(cwd) == cwd and (cwd == WORKSPACE or cwd.startswith(WORKSPACE + "/"))):
        return cwd
    return WORKSPACE


def panel_session(computer_id, generation, boot_id, models, forwarder, model, small_model):
    """The panel_launch session with this runtime's paths."""
    return panel_launch.PanelSession(computerId=computer_id, generation=generation, bootId=boot_id,
                                     models=models, forwarder=forwarder, model=model,
                                     smallFastModel=small_model, cli=RUNTIME_CLI, home=RUNTIME_HOME,
                                     configDir=RUNTIME_CONFIG_DIR)


def build_spec(cfg, lease, argv, env, *, root, netns_path, cwd=WORKSPACE, memory_mib=DEFAULT_MEMORY_MIB,
               pids_limit=DEFAULT_PIDS, launch_id, profile=CLAUDE):
    """The OCI spec for one CLI launch. argv/env come from the profile's launch builder only
    (panel_launch.build_command, codex_launch.build_command)."""
    if not (isinstance(argv, list) and argv and argv[0] == profile.cli and all(isinstance(a, str) for a in argv)):
        raise Refused("panel_runtime_bad_argv")
    if not (isinstance(env, dict) and all(isinstance(k, str) and isinstance(v, str) and "=" not in k for k, v in env.items())):
        raise Refused("panel_runtime_bad_env")
    generation = lease.get("generation")
    binds = profile.binds(cfg, lease)
    cpu_quota, _ = desktop.host_limits(cfg)
    host = f"ezil-gen-{generation}-e{lease['leaseEpoch']}"
    gen_dir = os.path.join(cfg.runDir, "gen")

    def bind(src, dst, opts):
        return {"destination": dst, "type": "bind", "source": src, "options": ["bind"] + opts}
    with open(cfg.seccompProfile, encoding="utf-8") as f:
        seccomp = json.load(f)
    seccomp.pop("_comment", None)
    return {
        "ociVersion": "1.2.0",
        "process": {
            "terminal": False, "user": {"uid": 0, "gid": 0},
            "args": list(argv), "env": [f"{k}={v}" for k, v in env.items()], "cwd": runtime_cwd(cwd),
            "capabilities": {"bounding": desktop.CAPS, "effective": desktop.CAPS, "permitted": desktop.CAPS},
            "rlimits": [{"type": "RLIMIT_NOFILE", "hard": 65536, "soft": 65536}],
            "noNewPrivileges": True,
            "apparmorProfile": cfg.apparmorProfile,
        },
        "root": {"path": root, "readonly": True},
        "hostname": host,
        "mounts": [
            {"destination": "/proc", "type": "proc", "source": "proc"},
            {"destination": "/dev", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "strictatime", "mode=755", "size=65536k"]},
            {"destination": "/tmp", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "nodev", "mode=1777", f"size={TMP_BYTES}"]},
            {"destination": "/run", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "nodev", "mode=755", "size=16m"]},
            bind(f"{cfg.dataMount}/workspace", WORKSPACE, ["rw", "nosuid", "nodev"]),
            *[bind(src, dst, list(opts)) for src, dst, opts in binds],
            bind(f"{gen_dir}/hosts", "/etc/hosts", ["ro"]),
            bind(f"{gen_dir}/hostname", "/etc/hostname", ["ro"]),
        ],
        "linux": {
            "namespaces": [{"type": "pid"}, {"type": "ipc"}, {"type": "uts"}, {"type": "mount"}, {"type": "cgroup"},
                           {"type": "network", "path": netns_path}],
            "cgroupsPath": f"{cfg.cgroupsPath}-{profile.cgroup_tag}-{launch_id}",
            "resources": {"cpu": {"quota": cpu_quota, "period": 100000}, "memory": {"limit": int(memory_mib) << 20},
                          "pids": {"limit": int(pids_limit)}, "devices": [{"allow": False, "access": "rwm"}]},
            "seccomp": seccomp,
            "maskedPaths": ["/proc/acpi", "/proc/asound", "/proc/kcore", "/proc/keys", "/proc/latency_stats",
                            "/proc/timer_list", "/proc/timer_stats", "/proc/sched_debug", "/proc/scsi",
                            "/sys/firmware", "/sys/devices/virtual/powercap"],
            "readonlyPaths": ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
        },
    }


# ------------------------------------------------------------------------ network
def netns_path(name=PANEL_NETNS):
    return f"/var/run/netns/{name}"


def netns_up(name=PANEL_NETNS):
    """The panel's network namespace with only loopback up (no veth, no route)."""
    names = subprocess.run(["ip", "netns", "list"], capture_output=True, text=True).stdout.split()
    if name not in names:
        subprocess.run(["ip", "netns", "add", name], check=True)
    subprocess.run(["ip", "-n", name, "link", "set", "lo", "up"], check=True)
    return netns_path(name)


def netns_down(name=PANEL_NETNS):
    names = subprocess.run(["ip", "netns", "list"], capture_output=True, text=True).stdout.split()
    if name in names:
        subprocess.run(["ip", "netns", "delete", name], capture_output=True, text=True)


def listen_in_netns(path, port, backlog=16):
    """A TCP listener on 127.0.0.1:<port> INSIDE the namespace at `path`. setns applies to the
    calling thread only, so a short-lived thread enters the namespace, binds and exits; the
    socket stays in that namespace while the process (and its upstream connections) stay in the
    host's."""
    out = {}

    def work():
        try:
            fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
            try:
                os.setns(fd, os.CLONE_NEWNET)
            finally:
                os.close(fd)
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", int(port)))
            s.listen(backlog)
            out["sock"] = s
        except BaseException as e:  # noqa: BLE001 - reported to the caller
            out["error"] = e
    t = threading.Thread(target=work, name="panel-netns-listen", daemon=True)
    t.start()
    t.join()
    if "error" in out:
        raise Refused("panel_listener_failed", type(out["error"]).__name__)
    return out["sock"]


# ------------------------------------------------------------------------ launch
class RuntimeProcess:
    """Popen-like handle for one launch (what panel_channel needs: stdin/stdout/stderr, wait, kill)."""

    def __init__(self, cfg, container_id, bundle, popen):
        self._cfg, self.container_id, self._bundle, self._popen = cfg, container_id, bundle, popen
        self.stdin, self.stdout, self.stderr = popen.stdin, popen.stdout, popen.stderr
        self._cleaned = False
        self._lock = threading.Lock()

    def _runc(self, *args):
        return desktop.runc(self._cfg, *args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=30)

    def kill(self):
        try:
            self._runc("kill", self.container_id, "KILL")
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            self._popen.kill()
        except OSError:
            pass

    def wait(self):
        rc = self._popen.wait()
        self.cleanup()
        return rc

    def cleanup(self):
        with self._lock:
            if self._cleaned:
                return
            self._cleaned = True
        try:
            self._runc("delete", "--force", self.container_id)
        except (OSError, subprocess.SubprocessError):
            pass
        shutil.rmtree(self._bundle, ignore_errors=True)


def launcher(cfg, lease, *, root, netns, memory_mib=DEFAULT_MEMORY_MIB, pids_limit=DEFAULT_PIDS,
             popen=subprocess.Popen, profile=CLAUDE):
    """panel_channel's launcher(argv, env, session, cwd) for this computer: one runc container per call."""
    check_lower(root)
    computer_id, generation = lease.get("computerId"), lease.get("generation")
    os.makedirs(profile.home_dir(cfg, computer_id, generation), mode=0o700, exist_ok=True)

    def launch(argv, env, session, cwd=WORKSPACE):
        if session.cli != profile.cli or session.home != profile.home:
            raise Refused("panel_runtime_bad_session")
        launch_id = uuid.uuid4().hex[:12]
        container_id = f"{profile.container_prefix}-{launch_id}"
        spec = build_spec(cfg, lease, argv, env, root=root, netns_path=netns, cwd=cwd, memory_mib=memory_mib,
                          pids_limit=pids_limit, launch_id=launch_id, profile=profile)
        bundle = os.path.join(cfg.runDir, profile.bundle_area, launch_id)
        os.makedirs(bundle, mode=0o700)
        desktop._write_private_atomic(os.path.join(bundle, "config.json"), json.dumps(spec).encode())
        try:
            p = popen([cfg.runcBin, "--root", os.path.join(cfg.runDir, "runc"), "--systemd-cgroup", "run",
                       "--bundle", bundle, container_id],
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"})
        except OSError:
            shutil.rmtree(bundle, ignore_errors=True)
            raise
        return RuntimeProcess(cfg, container_id, bundle, p)
    return launch


BUNDLE_RE = re.compile(r"[0-9a-f]{12}")


def reap_stale(cfg, runc=None, profile=CLAUDE):
    """After an unclean stop of the panel step (SIGKILL, OOM): end what its launches left.
    Each launch runs in its own systemd cgroup (cgroupsPath "-panel-<id>"), so the service's
    death does not end it: kill and delete every leftover ezil-panel-<12 hex> container (never
    the desktop, ezil-desktop), then remove leftover bundles in runDir/panel-runtime. Run once
    at startup, before anything is launched. Returns the container ids reaped. With another
    profile, only that profile's containers and bundles (never another panel's)."""
    runc = runc or desktop.runc
    container_re = CONTAINER_ID_RE if profile is CLAUDE else profile.container_re
    r = runc(cfg, "list", "--format", "json", capture_output=True, text=True, timeout=30)
    ids = []
    if r.returncode == 0:
        try:
            doc = json.loads(r.stdout or "null") or []
        except ValueError:
            doc = []
        ids = [c["id"] for c in (doc if isinstance(doc, list) else [])
               if isinstance(c, dict) and isinstance(c.get("id"), str) and container_re.fullmatch(c["id"])]
    for cid in ids:
        for args in (("kill", cid, "KILL"), ("delete", "--force", cid)):
            try:
                runc(cfg, *args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            except (OSError, subprocess.SubprocessError):
                pass
    bundles = os.path.join(cfg.runDir, profile.bundle_area)
    try:
        names = os.listdir(bundles)
    except FileNotFoundError:
        names = []
    for name in names:
        path = os.path.join(bundles, name)
        if BUNDLE_RE.fullmatch(name) and os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path, ignore_errors=True)
    return ids


def production_root(cfg):
    """The promoted lower this host's desktop runs on."""
    return cfgmod.lower_dir(cfg, cfgmod.host_digest(cfg))
