"""Managed CODEX_HOME for the EZiL-managed Codex panel (stdlib only).

Codex (the official extension's app-server, codex 0.173) reads CODEX_HOME, default ~/.codex, for
config.toml and for its ChatGPT sign-in (auth.json). For the EZiL intent only, the host renders a
SEPARATE directory whose config.toml makes the forwarder (codex_forwarder.py) Codex's only model
provider. The user's own ~/.codex is never named, read or written here, so the normal ChatGPT
sign-in mode, which runs without this CODEX_HOME, is unchanged.

render() writes, atomically and only by these names (nothing else in the directory is opened):
  * config.toml:
        model = "<default allowed model>"
        model_provider = "ezil"
        check_for_update_on_startup = false
        model_catalog_json = "<runtime home>/ezil-models.json"    (only with a catalog)
        [model_providers.ezil]
        name = "EZiL"
        base_url = "http://127.0.0.1:<port>/v1"     (the forwarder inside the runtime netns)
        wire_api = "responses"
        env_key = "EZIL_CODEX_LAUNCH_KEY"          (names the per-launch placeholder, never a grant)
        requires_openai_auth = false
        request_max_retries = 0
        stream_max_retries = 0
        [analytics]
        enabled = false                             (--analytics-default-enabled turns it on)
    No retries: the forwarder's Idempotency-Key binds the exact body bytes, and Codex's
    client_metadata key order differed between the captured requests (no retry was captured), so
    a client retry might carry other bytes, get another key and be charged again.
  * ezil-models.json, only when the caller passes a catalog: {"models": [...]}, exactly the
    allowed models in order. model_catalog_json is a FILE PATH (an inline JSON string fails with
    "Filename too long"). Each entry is Codex's own model-info for that slug at the exact Codex
    build that will run; render() checks only the slugs and copies entries verbatim. Without a
    catalog a stale ezil-models.json of an earlier launch is removed;
  * .ezil-managed-codex-home, a marker written when render() first claims an EMPTY directory. A
    non-empty directory without it is refused (codex_home_not_managed), so a misdirected render can
    never overwrite a user's own CODEX_HOME.

config.toml is rewritten from nothing at every launch: nothing Codex, the guest or a model's tool
wrote into it last time (a provider, an MCP server, another base_url) survives. The directory must
stay writable by Codex: it keeps its sessions, logs and state databases there. The config is
advisory either way; the forwarder decides what reaches the Gateway.

The returned environment ({CODEX_HOME: <runtime home>, EZIL_CODEX_LAUNCH_KEY: <placeholder>}) is
what the launcher adds to Codex's otherwise host-built environment. The placeholder is minted per
launch, is never a credential, and the forwarder never reads it (it copies no client header).
"""
import copy
import hashlib
import hmac
import json
import mmap
import os
import posixpath
import re
import secrets
import stat
import threading

from .fsops import Refused

CONFIG = "config.toml"
CATALOG = "ezil-models.json"
MARKER = ".ezil-managed-codex-home"
PROVIDER_ID = "ezil"
PROVIDER_NAME = "EZiL"
ENV_KEY = "EZIL_CODEX_LAUNCH_KEY"
PLACEHOLDER_PREFIX = "ezil-codex-placeholder."
# The Gateway's model alias rule (EZiL AI Gateway src/app.ts createResponse), as codex_forwarder.MODEL_RE.
MODEL_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
RUNTIME_HOME_RE = re.compile(r"/[A-Za-z0-9._/-]{0,1023}")
ENV_KEY_RE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
# Codex refuses a remote model catalog above 1 MiB (codex-rs models_endpoint.rs); the file gets the same bound.
MAX_CATALOG_BYTES = 1 << 20
FILE_MODE = 0o600
DIR_MODE = 0o700


def mint_placeholder():
    """A fresh per-launch value for ENV_KEY: random, and never a Gateway grant or key form."""
    return PLACEHOLDER_PREFIX + secrets.token_hex(16)


def forwarder_url(port):
    """The forwarder's base URL as Codex sees it inside the runtime netns."""
    if type(port) is not int or not 1 <= port <= 65535:
        raise Refused("codex_home_bad_port")
    return f"http://127.0.0.1:{port}/v1"


def _check_models(models):
    if not (isinstance(models, (list, tuple)) and models and len(set(models)) == len(models)
            and all(isinstance(m, str) and MODEL_RE.fullmatch(m) for m in models)):
        raise Refused("codex_home_bad_models")
    return list(models)


def _check_runtime_home(path):
    """An absolute, normalised path of safe ASCII characters (no '.' or '..' component, no '//')."""
    if not (isinstance(path, str) and RUNTIME_HOME_RE.fullmatch(path) and posixpath.normpath(path) == path
            and path != "/" and "//" not in path):
        raise Refused("codex_home_bad_runtime_home")
    return path


def _toml_str(value):
    """A TOML basic string. Every value rendered here is checked against a safe ASCII rule first,
    so no character needs escaping; anything else is refused rather than escaped."""
    if not (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._:/ -]{1,1024}", value)):
        raise Refused("codex_home_unsafe_value")
    return f'"{value}"'


def config_toml(*, port, models, runtime_home, env_key=ENV_KEY, with_catalog=False):
    """The config.toml text: top-level keys first, then the one provider table."""
    models = _check_models(models)
    runtime_home = _check_runtime_home(runtime_home)
    if not (isinstance(env_key, str) and ENV_KEY_RE.fullmatch(env_key)):
        raise Refused("codex_home_bad_env_key")
    lines = [
        "# Written by the EZiL host (codex_home.py) for Codex with EZiL, again at every launch.",
        f"model = {_toml_str(models[0])}",
        f"model_provider = {_toml_str(PROVIDER_ID)}",
        "check_for_update_on_startup = false",
    ]
    if with_catalog:
        lines.append(f"model_catalog_json = {_toml_str(posixpath.join(runtime_home, CATALOG))}")
    lines += [
        "",
        f"[model_providers.{PROVIDER_ID}]",
        f"name = {_toml_str(PROVIDER_NAME)}",
        f"base_url = {_toml_str(forwarder_url(port))}",
        'wire_api = "responses"',
        f"env_key = {_toml_str(env_key)}",
        "requires_openai_auth = false",
        "request_max_retries = 0",
        "stream_max_retries = 0",
        "",
        # The extension starts app-server with --analytics-default-enabled; this turns it off again (contract §1).
        "[analytics]",
        "enabled = false",
    ]
    return "\n".join(lines) + "\n"


def catalog_json(catalog, models):
    """{"models": [...]} with exactly the allowed models, in their order, entries copied verbatim."""
    models = _check_models(models)
    if not isinstance(catalog, (list, tuple)) or not all(isinstance(e, dict) for e in catalog):
        raise Refused("codex_home_bad_catalog")
    by_slug = {}
    for entry in catalog:
        slug = entry.get("slug")
        if not isinstance(slug, str) or slug in by_slug:
            raise Refused("codex_home_bad_catalog")
        by_slug[slug] = entry
    if set(by_slug) != set(models):
        raise Refused("codex_home_catalog_not_the_allowed_models")
    try:
        data = json.dumps({"models": [by_slug[m] for m in models]}, ensure_ascii=False, allow_nan=False).encode()
    except (TypeError, ValueError):
        raise Refused("codex_home_bad_catalog")
    if len(data) > MAX_CATALOG_BYTES:
        raise Refused("codex_home_catalog_too_large")
    return data


def _write_at(dfd, name, data):
    """Replace `name` in the open directory atomically: a private temp file, fsync, rename. The
    rename replaces whatever `name` was (a link included) and never follows it."""
    tmp = f".{name}.{secrets.token_hex(8)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, FILE_MODE, dir_fd=dfd)
    try:
        try:
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            os.fchmod(fd, FILE_MODE)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=dfd)
        except OSError:
            pass
        raise


def _claim(dfd):
    """True when this directory is (now) a managed CODEX_HOME: it has the marker, or it was empty
    and the marker was just written. Names are listed, never opened."""
    try:
        st = os.stat(MARKER, dir_fd=dfd, follow_symlinks=False)
        if stat.S_ISREG(st.st_mode):
            return True
        return False
    except FileNotFoundError:
        pass
    if os.listdir(dfd):
        return False
    _write_at(dfd, MARKER, b"EZiL managed CODEX_HOME. Never a user's own ~/.codex.\n")
    return True


def render(home, *, port, models, runtime_home=None, catalog=None, env_key=ENV_KEY):
    """Render the managed CODEX_HOME at host path `home` (created 0700 if missing; its last
    component must not be a link). `runtime_home` is where Codex sees that directory (default:
    `home`). `models` are the allowed models, the first being the default. `catalog` is an optional
    list of Codex model-info entries, exactly one per allowed model. Returns the environment to add
    to Codex's launch: {"CODEX_HOME": runtime_home, env_key: fresh placeholder}. Refused on any
    invalid input, a directory that is not a managed CODEX_HOME, or an unwritable file."""
    if not (isinstance(home, str) and os.path.isabs(home) and "\0" not in home):
        raise Refused("codex_home_bad_home")
    runtime_home = _check_runtime_home(home if runtime_home is None else runtime_home)
    text = config_toml(port=port, models=models, runtime_home=runtime_home, env_key=env_key,
                       with_catalog=catalog is not None).encode()
    data = None if catalog is None else catalog_json(catalog, models)
    try:
        os.makedirs(home, mode=DIR_MODE, exist_ok=True)
        dfd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise Refused("codex_home_unwritable")
    try:
        if not _claim(dfd):
            raise Refused("codex_home_not_managed")
        if data is not None:
            _write_at(dfd, CATALOG, data)
        else:
            try:
                st = os.stat(CATALOG, dir_fd=dfd, follow_symlinks=False)
                if not stat.S_ISDIR(st.st_mode):
                    os.unlink(CATALOG, dir_fd=dfd)
            except FileNotFoundError:
                pass
        _write_at(dfd, CONFIG, text)
    except OSError:
        raise Refused("codex_home_unwritable")
    finally:
        os.close(dfd)
    return {"CODEX_HOME": runtime_home, env_key: mint_placeholder()}


# ------------------------------------------------------------------ embedded catalog entry
# The catalog entry is the verified binary's OWN embedded model-info for the slug (contract §1): extracted at
# launch, never committed or redistributed. The pinned binary embeds a pretty-printed {"models": [...]} object
# (`{\n  "models": [`), so the object start allows whitespace. Accepted only if the entry's canonical digest is
# the pin (§6): sha256 of json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False).
CATALOG_SLUG = "gpt-6.1-sol"
CATALOG_ENTRY_SHA256 = "9facdcab82e33a3edd76b6fbc7b990562f4f466bd310d6a32b5457a8bfe9bc34"
MAX_BINARY_BYTES = 1 << 30
# How far before the slug the enclosing object may start, and how long it may be (the pinned build: ~195 KB
# before, ~668 KB long).
CATALOG_LOOKBEHIND = 4 << 20
CATALOG_MAX_SPAN = 8 << 20
_MODELS_START_RE = re.compile(rb'\{\s*"models"\s*:')
_STRUCTURAL_RE = re.compile(rb'[{}"\\]')


def entry_digest(entry):
    return hashlib.sha256(json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
                          .encode("utf-8")).hexdigest()


def _enclosing_end(data, start, limit):
    """Index just past the object that opens at data[start] ('{'), by brace matching outside JSON strings."""
    depth, in_str, i = 0, False, start
    end = min(len(data), start + limit)
    while i < end:
        m = _STRUCTURAL_RE.search(data, i, end)
        if m is None:
            break
        c, i = m.group(), m.end()
        if in_str:
            if c == b"\\":
                i += 1                               # the escaped character, whatever it is
            elif c == b'"':
                in_str = False
        elif c == b'"':
            in_str = True
        elif c == b"{":
            depth += 1
        elif c == b"}":
            depth -= 1
            if depth == 0:
                return i
    raise Refused("codex_catalog_malformed")


def extract_catalog_entry(data, slug=CATALOG_SLUG, expected_sha256=CATALOG_ENTRY_SHA256):
    """The `slug` entry of the {"models": [...]} object embedded in `data` (bytes, or an mmap of the verified
    binary), verbatim, accepted only if its canonical digest is `expected_sha256`; Refused otherwise."""
    if not (isinstance(slug, str) and MODEL_RE.fullmatch(slug)):
        raise Refused("codex_catalog_bad_slug")
    hits = []
    for needle in (f'"slug": "{slug}"'.encode(), f'"slug":"{slug}"'.encode()):
        at = data.find(needle)
        while at >= 0:
            hits.append(at)
            at = data.find(needle, at + 1)
    if not hits:
        raise Refused("codex_catalog_not_found")
    if len(hits) != 1:
        raise Refused("codex_catalog_ambiguous")
    at = hits[0]
    window_start = max(0, at - CATALOG_LOOKBEHIND)
    starts = [m.start() for m in _MODELS_START_RE.finditer(data, window_start, at)]
    if not starts:
        raise Refused("codex_catalog_not_found")
    start = starts[-1]
    end = _enclosing_end(data, start, CATALOG_MAX_SPAN)
    if not start < at < end:
        raise Refused("codex_catalog_malformed")
    try:
        doc = json.loads(bytes(data[start:end]).decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Refused("codex_catalog_malformed") from None
    models = doc.get("models") if isinstance(doc, dict) else None
    entries = [m for m in models if isinstance(m, dict) and m.get("slug") == slug] if isinstance(models, list) else []
    if len(entries) != 1:
        raise Refused("codex_catalog_malformed")
    if not hmac.compare_digest(entry_digest(entries[0]), expected_sha256):
        raise Refused("codex_catalog_digest_mismatch")
    return entries[0]


def catalog_entry_from_binary(path, slug=CATALOG_SLUG, expected_sha256=CATALOG_ENTRY_SHA256):
    """extract_catalog_entry over the regular file at `path` (not followed if a link), memory-mapped."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise Refused("codex_catalog_unreadable") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= MAX_BINARY_BYTES:
            raise Refused("codex_catalog_unreadable")
        try:
            mm = mmap.mmap(fd, 0, prot=mmap.PROT_READ)
        except (OSError, ValueError):
            raise Refused("codex_catalog_unreadable") from None
        try:
            return extract_catalog_entry(mm, slug, expected_sha256)
        finally:
            mm.close()
    finally:
        os.close(fd)


class CatalogCache:
    """The extracted entry per binary identity (st_dev, st_ino, st_size, st_mtime_ns): the ~300 MB binary is
    scanned once, not at every tick or launch. A refusal is not cached."""

    def __init__(self, slug=CATALOG_SLUG, expected_sha256=CATALOG_ENTRY_SHA256, extract=catalog_entry_from_binary):
        self.slug, self.expected, self.extract = slug, expected_sha256, extract
        self._key, self._entry = None, None
        self._lock = threading.Lock()

    def entry(self, path):
        try:
            st = os.stat(path, follow_symlinks=False)
        except OSError:
            raise Refused("codex_catalog_unreadable") from None
        key = (path, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
        with self._lock:
            if self._key != key:
                entry = self.extract(path, self.slug, self.expected)
                self._key, self._entry = key, entry
            return copy.deepcopy(self._entry)

    def catalog(self, path, models):
        """The catalog render() takes for `models`: one entry per model, so only [slug] is ever served."""
        if list(models) != [self.slug]:
            raise Refused("codex_home_catalog_not_the_allowed_models")
        return [self.entry(path)]
