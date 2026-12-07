"""Host-built argv and env for the managed Claude Code panel (guest request is HOSTILE).

The official Claude Code extension in the guest spawns its process wrapper with the CLI
arguments it wants; with the per-boot panel socket bound in, the wrapper relays those
arguments to the host (panel_channel.py) instead of running anything. The guest is UID 0
and user controlled, so its argv is only a REQUEST:

  * it must be one of the shapes the 2.1.334 extension was recorded sending (the stub
    wrapper logs of the claude-launch lab): the two probes, token for token, or the
    stream-json session, whose flags are parsed one by one and whose values are checked
    (the model against the session's allowed set, a resumed session id as a lowercase
    UUID, the thinking budget as a bounded integer);
  * everything else is refused, including any unknown flag, a positional prompt, a value
    that looks like a flag, a repeated flag, `--dangerously-skip-permissions`,
    `--mcp-config`, `--settings`, `--add-dir`, `--plugin-dir`, `--allowedTools`,
    `--permission-mode bypassPermissions`, `-p` and system-prompt overrides;
  * the argv that runs is rebuilt by the host in a fixed order from the parsed values,
    with the host's own program path; no guest token is passed through unparsed;
  * the env is built from nothing: the guest's environment never reaches the host, and
    the token is a fixed placeholder that the host forwarder (ANTHROPIC_BASE_URL)
    replaces. No credential is ever given to the CLI here or to the guest.
"""
import re
from dataclasses import dataclass

from .fsops import Refused
from .lease import UUID_RE

VERSION = "2.1.334"

# The two probes the extension sends before a session, exactly as recorded. Launched through a
# process wrapper, 2.1.334 puts "--ignore-persisted-trust" first (extension.js av(): the
# extension, not the CLI, owns folder trust), so each probe is accepted with or without it.
TRUST_FLAG = "--ignore-persisted-trust"
SETTINGS_PROBE = ("--setting-sources", "user", "workspace-trust", "--json")
AUTH_STATUS_PROBE = ("auth", "status", "--json")
PROBES = (SETTINGS_PROBE, AUTH_STATUS_PROBE, (TRUST_FLAG, *SETTINGS_PROBE), (TRUST_FLAG, *AUTH_STATUS_PROBE))

# The recorded session form, in the order the extension sends it:
#   --output-format stream-json --verbose --input-format stream-json
#   --max-thinking-tokens=31999 | --thinking=disabled | --thinking=adaptive
#   --permission-prompt-tool=stdio --setting-sources=user --permission-mode=default --debug
#   --debug-to-stderr --enable-auth-status --no-chrome --replay-user-messages
#   --ignore-persisted-trust
# (the official 2.1.334 panel, captured on the managed route; the thinking and effort forms are
# the SDK argv builder's in extension.js). The official 2.1.337 panel sends the same form and, for a
# folder it does not trust, a trailing --safe-mode, which starts the CLI with every customization
# (CLAUDE.md, skills, plugins, hooks, MCP servers, custom commands and agents) disabled: it only
# takes capability away, so it passes as an optional switch. For a folder it trusts, 2.1.337 asks
# for --setting-sources=user,project,local instead: that request is accepted, and the CLI still runs
# with the fixed user (the managed panel never reads the workspace's settings files, as with 2.1.334).
# Value flags: fixed values (the only value that runs), then closed sets.
_FIXED = {
    "--output-format": "stream-json",
    "--input-format": "stream-json",
    "--permission-prompt-tool": "stdio",
    "--setting-sources": "user",
    "--permission-mode": "default",
}
# Requests accepted for a fixed flag besides its own value; the rebuilt argv carries the fixed value.
_NARROWED = {"--setting-sources": frozenset(("user,project,local",))}
_CHOICES = {
    "--thinking": frozenset(("adaptive", "disabled")),
    "--effort": frozenset(("low", "medium", "high", "xhigh", "max")),
}
SAFE_MODE_FLAG = "--safe-mode"
_SWITCHES = ("--verbose", "--debug", "--debug-to-stderr", "--enable-auth-status", "--no-chrome",
             "--replay-user-messages", TRUST_FLAG, SAFE_MODE_FLAG)
# Required exactly once; the rest are optional (still at most once).
_REQUIRED = ("--output-format", "--input-format", "--permission-prompt-tool", "--setting-sources",
             "--permission-mode", "--verbose")
SESSION_ORDER = ("--output-format", "--verbose", "--input-format", "--max-thinking-tokens", "--thinking",
                 "--effort", "--permission-prompt-tool", "--setting-sources", "--permission-mode", "--debug",
                 "--debug-to-stderr", "--enable-auth-status", "--no-chrome", "--replay-user-messages",
                 TRUST_FLAG, SAFE_MODE_FLAG, "--model", "--resume")
MAX_THINKING_TOKENS = 128000
SESSION_ID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
MODEL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}")
BOOT_ID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
FORWARDER_RE = re.compile(r"https?://(127\.0\.0\.1|\[::1\]|[a-z0-9][a-z0-9.-]{0,252}):[0-9]{1,5}(/[A-Za-z0-9._~/-]{0,256})?")
MAX_ARGS = 64
MAX_ARG_CHARS = 512

# Not a secret: the host forwarder at ANTHROPIC_BASE_URL authenticates upstream itself.
PLACEHOLDER_TOKEN = "ezil-panel-forwarder-placeholder"
# Paths inside the host's isolated runtime (the launcher adapter provides them).
RUNTIME_CLI = f"/usr/local/lib/ezil/claude-code/{VERSION}/claude"
RUNTIME_HOME = "/home/ezil-panel"
RUNTIME_CONFIG_DIR = "/home/ezil-panel/.claude"
RUNTIME_PATH = "/usr/local/bin:/usr/bin:/bin"


@dataclass(frozen=True)
class PanelSession:
    """One computer's panel binding, built by the host from the trusted lease and boot."""
    computerId: str
    generation: int
    bootId: str
    models: tuple
    forwarder: str
    model: str = ""
    smallFastModel: str = ""
    # The CLI's own max_tokens ceiling (CLAUDE_CODE_MAX_OUTPUT_TOKENS, honored by 2.1.334 on the
    # foreground and the small-model calls): the forwarder's cap, so a stock request fits it.
    maxOutputTokens: int = 0
    cli: str = RUNTIME_CLI
    home: str = RUNTIME_HOME
    configDir: str = RUNTIME_CONFIG_DIR

    def __post_init__(self):
        if not (isinstance(self.computerId, str) and UUID_RE.fullmatch(self.computerId)):
            raise Refused("panel_bad_computer")
        if not (type(self.generation) is int and self.generation >= 0):
            raise Refused("panel_bad_generation")
        if not (isinstance(self.bootId, str) and BOOT_ID_RE.fullmatch(self.bootId)):
            raise Refused("panel_bad_boot")
        models = tuple(self.models) if isinstance(self.models, (list, tuple)) else ()
        if not models or any(not (isinstance(m, str) and MODEL_RE.fullmatch(m)) for m in models):
            raise Refused("panel_bad_models")
        object.__setattr__(self, "models", models)
        if not (isinstance(self.forwarder, str) and FORWARDER_RE.fullmatch(self.forwarder)):
            raise Refused("panel_bad_forwarder")
        object.__setattr__(self, "model", self.model or models[0])
        object.__setattr__(self, "smallFastModel", self.smallFastModel or self.model)
        if self.model not in models or self.smallFastModel not in models:
            raise Refused("panel_bad_models")
        if not (type(self.maxOutputTokens) is int and 0 <= self.maxOutputTokens <= MAX_THINKING_TOKENS):
            raise Refused("panel_bad_max_tokens")
        for p in (self.cli, self.home, self.configDir):
            if not (isinstance(p, str) and p.startswith("/") and "\0" not in p):
                raise Refused("panel_bad_runtime_path")


def _split(token):
    """'--name=value' -> ('--name', 'value'); '--name' -> ('--name', None)."""
    if token.startswith("--") and "=" in token:
        name, value = token.split("=", 1)
        return name, value
    return token, None


def _session_flags(args):
    """Parse the session form into {flag: value-or-True}; Refused on anything else."""
    seen = {}
    i = 0
    while i < len(args):
        name, value = _split(args[i])
        i += 1
        if name in seen:
            raise Refused("panel_repeated_flag", name)
        if name in _SWITCHES:
            if value is not None:
                raise Refused("panel_bad_value", name)
            seen[name] = True
            continue
        if name not in _FIXED and name not in _CHOICES and name not in ("--max-thinking-tokens", "--model", "--resume"):
            raise Refused("panel_unknown_flag")
        if value is None:
            if i >= len(args):
                raise Refused("panel_missing_value", name)
            value = args[i]
            i += 1
        if value.startswith("-") or value == "":
            raise Refused("panel_bad_value", name)
        seen[name] = value
    return seen


def _validate_session(flags, session):
    for name in _REQUIRED:
        if name not in flags:
            raise Refused("panel_missing_flag", name)
    for name, want in _FIXED.items():
        if name in flags and flags[name] != want and flags[name] not in _NARROWED.get(name, ()):
            raise Refused("panel_bad_value", name)
    for name, allowed in _CHOICES.items():
        if name in flags and flags[name] not in allowed:
            raise Refused("panel_bad_value", name)
    if "--max-thinking-tokens" in flags:
        v = flags["--max-thinking-tokens"]
        if not (re.fullmatch(r"[0-9]{1,6}", v) and int(v) <= MAX_THINKING_TOKENS):
            raise Refused("panel_bad_value", "--max-thinking-tokens")
    if "--model" in flags and flags["--model"] not in session.models:
        raise Refused("panel_model_not_allowed")
    if "--resume" in flags and not SESSION_ID_RE.fullmatch(flags["--resume"]):
        raise Refused("panel_bad_session_id")


def build_env(session):
    """The CLI's whole environment, from nothing but the host's session."""
    ceiling = {"CLAUDE_CODE_MAX_OUTPUT_TOKENS": str(session.maxOutputTokens)} if session.maxOutputTokens else {}
    return {
        **ceiling,
        "PATH": RUNTIME_PATH,
        "HOME": session.home,
        "CLAUDE_CONFIG_DIR": session.configDir,
        "ANTHROPIC_BASE_URL": session.forwarder,
        "ANTHROPIC_AUTH_TOKEN": PLACEHOLDER_TOKEN,
        "ANTHROPIC_MODEL": session.model,
        "ANTHROPIC_SMALL_FAST_MODEL": session.smallFastModel,
        "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS": "1",
        "DISABLE_TELEMETRY": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "DISABLE_AUTOUPDATER": "1",
    }


def is_probe(guest_argv):
    """True only for one of the recorded probes, token for token (build_command runs those as
    they are). panel_channel charges a probe to the intent's separate probe budget; anything
    else, a session included, is charged to its launches."""
    return isinstance(guest_argv, (list, tuple)) and tuple(guest_argv) in PROBES


def build_command(guest_argv, session):
    """(argv, env) the host runs for this guest request, or raise Refused."""
    if not isinstance(session, PanelSession):
        raise Refused("panel_bad_session")
    if not (isinstance(guest_argv, (list, tuple)) and 0 < len(guest_argv) <= MAX_ARGS):
        raise Refused("panel_bad_argv")
    for a in guest_argv:
        if not (isinstance(a, str) and 0 < len(a) <= MAX_ARG_CHARS) or any(ord(c) < 0x20 or ord(c) == 0x7F for c in a):
            raise Refused("panel_bad_argv")
    args = tuple(guest_argv)
    if is_probe(args):
        return [session.cli, *args], build_env(session)
    flags = _session_flags(args)
    _validate_session(flags, session)
    argv = [session.cli]
    for name in SESSION_ORDER:
        if name not in flags:
            continue
        value = _FIXED.get(name, flags[name])           # a narrowed request runs with the fixed value
        if value is True:
            argv.append(name)
        elif name in ("--output-format", "--input-format", "--model", "--resume"):
            argv += [name, value]
        else:
            argv.append(f"{name}={value}")
    return argv, build_env(session)
