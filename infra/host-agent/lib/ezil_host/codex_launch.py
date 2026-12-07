"""Host-built argv and env for the managed Codex panel (guest request is HOSTILE), contract §1 and §3.

The official Codex extension starts Codex in exactly one place (startCodexProcess), with exactly this argv:

    -c features.code_mode_host=true -c features.windows_sandbox_service=true app-server --analytics-default-enabled

With the per-boot Codex socket bound in, the EZiL wrapper (codex_guest.WRAPPER) relays that argv and the
working folder to the host (panel_channel, PROTOCOL below). The guest is UID 0 and user controlled, so the argv
is only a REQUEST: anything but that exact token list is refused (panel_channel answers ERROR `refused`) and
nothing runs. The host runs its own verified binary (vendor_codex's codex.vendor, never the guest's bytes) in
the isolated runtime (panel_runtime with RUNTIME below) with an environment built from nothing:

    {CODEX_HOME, EZIL_CODEX_LAUNCH_KEY, HOME, PATH, RUST_LOG=warn, CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_vscode}

CODEX_HOME and the per-launch placeholder EZIL_CODEX_LAUNCH_KEY come from codex_home.render at launch time
(launch_env); PATH has the verified tree first. No guest environment, credential or host path is ever passed.
Each OPEN consumes one launch of the current ci1 intent (codex_intent; no probe budget).
"""
import os
import re
from dataclasses import dataclass

from . import codex_guest, panel_channel, panel_runtime, vendor_cli, vendor_codex
from .fsops import Refused
from .lease import UUID_RE

ARGV = ("-c", "features.code_mode_host=true", "-c", "features.windows_sandbox_service=true", "app-server",
        "--analytics-default-enabled")
RUNTIME_DIR = "/run/ezil-codex"
RUNTIME_BIN = f"{RUNTIME_DIR}/bin"
RUNTIME_CLI = f"{RUNTIME_BIN}/{codex_guest.VENDOR_NAME}"
RUNTIME_HOME = f"{RUNTIME_DIR}/home"
RUNTIME_PATH = f"{RUNTIME_BIN}:/usr/local/bin:/usr/bin:/bin"
RUNTIME_NETNS = "ezil-codex-panel"
ENV_KEYS = frozenset(("CODEX_HOME", "EZIL_CODEX_LAUNCH_KEY", "HOME", "PATH", "RUST_LOG",
                      "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"))
BOOT_ID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
MODEL_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")


@dataclass(frozen=True)
class CodexSession:
    """One computer's Codex panel binding, built by the host from the trusted lease, boot and intent models."""
    computerId: str
    generation: int
    bootId: str
    models: tuple
    cli: str = RUNTIME_CLI
    home: str = RUNTIME_HOME
    path: str = RUNTIME_PATH

    def __post_init__(self):
        if not (isinstance(self.computerId, str) and UUID_RE.fullmatch(self.computerId)):
            raise Refused("codex_bad_computer")
        if not (type(self.generation) is int and self.generation >= 0):
            raise Refused("codex_bad_generation")
        if not (isinstance(self.bootId, str) and BOOT_ID_RE.fullmatch(self.bootId)):
            raise Refused("codex_bad_boot")
        models = tuple(self.models) if isinstance(self.models, (list, tuple)) else ()
        if not models or len(set(models)) != len(models) or any(
                not (isinstance(m, str) and MODEL_RE.fullmatch(m)) or m.startswith("claude-") for m in models):
            raise Refused("codex_bad_models")
        object.__setattr__(self, "models", models)
        for p in (self.cli, self.home):
            if not (isinstance(p, str) and p.startswith("/") and "\0" not in p):
                raise Refused("codex_bad_runtime_path")

    @property
    def model(self):
        return self.models[0]


def base_env(session):
    """Everything but CODEX_HOME and the per-launch placeholder (codex_home.render adds those at launch)."""
    return {"HOME": session.home, "PATH": session.path, "RUST_LOG": "warn",
            "CODEX_INTERNAL_ORIGINATOR_OVERRIDE": "codex_vscode"}


def build_command(guest_argv, session):
    """(argv, base env) for the extension's one measured launch; Refused for anything else."""
    if not isinstance(session, CodexSession):
        raise Refused("codex_bad_session")
    if not (isinstance(guest_argv, (list, tuple)) and all(isinstance(a, str) for a in guest_argv)
            and tuple(guest_argv) == ARGV):
        raise Refused("codex_launch_refused")
    return [session.cli, *ARGV], base_env(session)


def launch_env(env, home_env):
    """The whole launch environment: the base env plus codex_home.render's {CODEX_HOME, EZIL_CODEX_LAUNCH_KEY}.
    Refused unless the result is exactly ENV_KEYS (nothing else can be added on the way)."""
    if not (isinstance(env, dict) and isinstance(home_env, dict)) or set(home_env) != {"CODEX_HOME", "EZIL_CODEX_LAUNCH_KEY"} \
            or set(env) & set(home_env):
        raise Refused("codex_launch_bad_env")
    full = {**env, **home_env}
    if set(full) != ENV_KEYS or not all(isinstance(v, str) for v in full.values()):
        raise Refused("codex_launch_bad_env")
    return full


PROTOCOL = panel_channel.Protocol(
    session_type=CodexSession,
    build_command=lambda argv, s: build_command(argv, s),
    is_probe=lambda argv: False,
    gate_model=lambda s: s.model,
    intent_matches=lambda intent, s: isinstance(intent.get("models"), list) and tuple(intent["models"]) == s.models)


def home_dir(cfg, computer_id, generation):
    """The managed CODEX_HOME on the host root volume, per computer and generation: never the data volume, never
    the guest's ~/.codex. Codex keeps its sessions there (retained, as panel_runtime.home_dir for Claude)."""
    vendor_cli.store_dir(cfg, computer_id, generation)          # same id/generation checks
    return os.path.join(cfg.stateDir, "codex-panel", computer_id, f"g{generation}", "home")


def _binds(cfg, lease):
    computer_id, generation = lease.get("computerId"), lease.get("generation")
    # The verified tree: read-only, exec allowed (codex.vendor, rg, bwrap, the code-mode host).
    # The home: the managed CODEX_HOME (and HOME). Codex's arg0 helper links there point into the bin bind.
    return [(vendor_codex.store_dir(cfg, computer_id, generation), RUNTIME_BIN, list(vendor_codex.BIND_OPTIONS)),
            (home_dir(cfg, computer_id, generation), RUNTIME_HOME, ["rw", "nosuid", "nodev", "noexec"])]


RUNTIME = panel_runtime.Profile(container_prefix="ezil-codex", bundle_area="codex-runtime", cgroup_tag="codex",
                                netns=RUNTIME_NETNS, cli=RUNTIME_CLI, home=RUNTIME_HOME,
                                binds=lambda cfg, lease: _binds(cfg, lease),
                                home_dir=lambda cfg, c, g: home_dir(cfg, c, g))
