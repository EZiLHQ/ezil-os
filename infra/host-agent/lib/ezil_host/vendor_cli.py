"""Host-owned, digest-verified copy of the official Claude Code CLI the user installed.

The editor extensions dir sits on the profiles bind, mounted noexec (§3a.9), so the
official Claude Code extension cannot start its bundled CLI there (EACCES). The image
does not carry the vendor's program. Before each start of a computer's own desktop the
host instead:

  * finds the program in the extension the user installed (either folder layout), walking
    the HOSTILE profiles tree one component at a time with no-follow opens (fsops), and
    checks its digest; without a currently installed, matching source nothing is bound,
    whatever an earlier start left behind;
  * keeps the copy per computer and generation (from the trusted lease), so one owner's
    copy is never bound for another computer or a later placement, and drops every other
    computer's or generation's copy;
  * copies through a private, uniquely named host temporary file (complete writes, fsync),
    re-hashes that file and publishes it only if it still has the pinned official Linux
    x64 digest, by atomic replace on the host root volume (never the data volume);
  * binds that directory read-only (exec allowed, nosuid, nodev) at the fixed path the
    image's claudeCode.claudeProcessWrapper runs (worker/claude-code/).

The profiles bind stays noexec and the guest never gets a writable or profile-backed
executable. A missing, changed or unreadable source only leaves the bind out: the desktop
still starts and the wrapper tells the user what to do.

Versions. The program is accepted only at a compiled digest: VERSION's, or one in
ALSO_OFFICIAL (2.1.337, the official release marketplace auto-update put on persisted
profiles). Which one is copied is the version code-server will load: the single official entry
of the profile's extensions.json, whose folder must be that version's own (_active). It is
bound at that version's own path, the one the image's wrapper runs for that version's
extension. Without a readable index only VERSION's folders are looked at, as before. Nothing
is redistributed: the bytes are always the user's own install.
"""
import hashlib
import json
import os
import secrets
import shutil
import stat
import sys

from .fsops import FILE_FLAGS, Refused, open_dir_below
from .lease import UUID_RE

VERSION = "2.1.334"
SHA256 = "38f89b5acce0c658cd0145adb53b27bcd26fa046f068d858f2df98c9f0467b05"
# Other official linux-x64 releases accepted from the user's own install, by the digest of
# extension/resources/native-binary/claude in the official Open VSX VSIX (2.1.337: VSIX sha256
# 313c482e642e31c3e3f9b99ee2740468ec07d3c5a0035db38900e8a253b28dc3). Keep equal to the wrapper's
# `also=` list (worker/claude-code/claude-process-wrapper.sh).
ALSO_OFFICIAL = {"2.1.337": "e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282"}
INDEX, MAX_INDEX_BYTES = "extensions.json", 1 << 20
# Folder names code-server gives the official linux-x64 extension: gallery install, then a
# direct install of the same official VSIX file.
SOURCES = (f"anthropic.claude-code-{VERSION}-linux-x64", f"anthropic.claude-code-{VERSION}")
MEMBER_DIR, MEMBER = "resources/native-binary", "claude"
MAX_BYTES = 1 << 30
# Where the image's wrapper (pinned=) runs it; the bind replaces the whole directory.
CONTAINER_DIR = f"/usr/local/lib/ezil/claude-code/{VERSION}"
BIND_OPTIONS = ["ro", "nosuid", "nodev"]


def root_dir(cfg):
    return os.path.join(cfg.stateDir, "vendor-cli")


def store_dir(cfg, computer_id, generation, version=None):
    if not (isinstance(computer_id, str) and UUID_RE.fullmatch(computer_id)):
        raise Refused("vendor_cli_bad_computer")
    if not (type(generation) is int and generation >= 0):
        raise Refused("vendor_cli_bad_generation")
    return os.path.join(root_dir(cfg), computer_id, f"g{generation}", "claude-code", version or VERSION)


def digest(version):
    """The compiled official digest of a supported version (KeyError otherwise)."""
    return SHA256 if version == VERSION else ALSO_OFFICIAL[version]


def sources(version):
    """Folder names code-server gives the official linux-x64 extension of `version`."""
    return (f"anthropic.claude-code-{version}-linux-x64", f"anthropic.claude-code-{version}")


def container_dir(version):
    return f"/usr/local/lib/ezil/claude-code/{version}"


def _active(cfg):
    """The official extension code-server will load, from the profile's extensions.json (a HOSTILE
    file, read no-follow and size-capped): (version, folder) for exactly one supported entry whose
    folder is that version's own; False when the index is readable and names no such entry (nothing
    is bound, whatever folders remain); None when there is no readable index (then only VERSION's
    folders are looked at, as before this index check existed). Only selects among compiled
    digests: the program itself is still verified byte for byte."""
    try:
        dfd = open_dir_below(cfg.dataMount, "profiles/code-server-extensions")
    except Refused:
        return None
    try:
        fd = os.open(INDEX, FILE_FLAGS, dir_fd=dfd)
    except OSError:
        return None
    finally:
        os.close(dfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_INDEX_BYTES:
            return None
        data = os.read(fd, MAX_INDEX_BYTES + 1)
    finally:
        os.close(fd)
    try:
        entries = json.loads(data)
    except (ValueError, RecursionError):        # malformed, or nested deep enough to exhaust the parser
        return None
    if not isinstance(entries, list):
        return None
    mine = [e for e in entries if isinstance(e, dict) and isinstance(e.get("identifier"), dict)
            and isinstance(e["identifier"].get("id"), str) and e["identifier"]["id"].lower() == "anthropic.claude-code"]
    if len(mine) != 1:
        return False
    version, folder = mine[0].get("version"), mine[0].get("relativeLocation")
    if not (isinstance(version, str) and isinstance(folder, str)) or (version != VERSION and version not in ALSO_OFFICIAL):
        return False
    return (version, folder) if folder in sources(version) else False


def _hash_fd(fd, limit=MAX_BYTES):
    h, total = hashlib.sha256(), 0
    while chunk := os.read(fd, 1 << 20):
        total += len(chunk)
        if total > limit:
            raise Refused("vendor_cli_source_too_large")
        h.update(chunk)
    return h.hexdigest()


def _open_source(dir_fd):
    """The regular file MEMBER below dir_fd, opened without following a link."""
    st = os.stat(MEMBER, dir_fd=dir_fd, follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES:
        raise Refused("vendor_cli_source_not_regular")
    fd = os.open(MEMBER, FILE_FLAGS, dir_fd=dir_fd)
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or (fst.st_ino, fst.st_dev) != (st.st_ino, st.st_dev):
        os.close(fd)
        raise Refused("vendor_cli_source_changed")
    return fd


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0:
            raise Refused("vendor_cli_short_write")
        view = view[n:]


def _published(path, sha=None):
    """The stored copy, accepted only as a root-owned regular 0755 file of the pinned digest."""
    try:
        fd = os.open(path, FILE_FLAGS)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o755:
            return False
        return _hash_fd(fd) == (sha or SHA256)
    except Refused:
        return False
    finally:
        os.close(fd)


def _copy_verified(src_fd, dst_dir, sha=None):
    """Copy the open source into dst_dir/MEMBER through a private temp file that is
    re-hashed before the atomic replace. True only on a verified publication."""
    sha = sha or SHA256
    tmp = os.path.join(dst_dir, f".{MEMBER}.{secrets.token_hex(8)}.tmp")
    out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        h, total = hashlib.sha256(), 0
        while chunk := os.read(src_fd, 1 << 20):
            total += len(chunk)
            if total > MAX_BYTES:
                raise Refused("vendor_cli_source_too_large")
            h.update(chunk)
            _write_all(out, chunk)
        if h.hexdigest() != sha:
            raise Refused("vendor_cli_digest_mismatch")
        os.fchmod(out, 0o755)
        os.fsync(out)
        os.close(out)
        out = None
        check = os.open(tmp, FILE_FLAGS)
        try:
            if _hash_fd(check) != sha:
                raise Refused("vendor_cli_copy_corrupt")
        finally:
            os.close(check)
        os.replace(tmp, os.path.join(dst_dir, MEMBER))
        dfd = os.open(dst_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
        return True
    finally:
        if out is not None:
            os.close(out)
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def _drop_others(cfg, keep):
    """Remove every other computer's or generation's copy (host-owned paths only)."""
    root = root_dir(cfg)
    for computer in os.listdir(root):
        cdir = os.path.join(root, computer)
        if computer != keep[0]:
            shutil.rmtree(cdir, ignore_errors=True)
            continue
        for gen in os.listdir(cdir):
            if gen != keep[1]:
                shutil.rmtree(os.path.join(cdir, gen), ignore_errors=True)


def _drop_other_versions(cfg, computer_id, generation, keep):
    """Remove this computer's copies of every version but `keep` (None: all of them), so at most
    the one version bound into this boot's desktop stays published (published_version)."""
    vdir = os.path.dirname(store_dir(cfg, computer_id, generation))
    try:
        names = os.listdir(vdir)
    except FileNotFoundError:
        return
    for name in names:
        if name != keep:
            shutil.rmtree(os.path.join(vdir, name), ignore_errors=True)


def published_version(cfg, computer_id, generation):
    """The one supported version whose copy is published for this computer (a root-owned regular
    0755 file in its store), or None when there is none or more than one. provision keeps only
    the version it bound into the desktop, so this is the CLI the guest's extension runs; its
    digest was checked when it was published."""
    found = []
    for version in (VERSION, *ALSO_OFFICIAL):
        try:
            st = os.stat(os.path.join(store_dir(cfg, computer_id, generation, version), MEMBER), follow_symlinks=False)
        except OSError:
            continue
        if stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o755:
            found.append(version)
    return found[0] if len(found) == 1 else None


def provision(cfg, lease):
    """Return the extra bind for this computer's verified CLI, or [] (never raises)."""
    try:
        computer_id, generation = lease.get("computerId"), lease.get("generation")
        store_dir(cfg, computer_id, generation)                     # validates the lease identity
        os.makedirs(root_dir(cfg), mode=0o755, exist_ok=True)
        _drop_others(cfg, (computer_id, f"g{generation}"))
        active = _active(cfg)
        _drop_other_versions(cfg, computer_id, generation, None if active is False else active[0] if active else VERSION)
        if active is False:
            return []
        for version, name in [active] if active else [(VERSION, n) for n in SOURCES]:
            dst, sha = store_dir(cfg, computer_id, generation, version), digest(version)
            os.makedirs(dst, mode=0o755, exist_ok=True)
            published = os.path.join(dst, MEMBER)
            try:
                src_dir = open_dir_below(cfg.dataMount, f"profiles/code-server-extensions/{name}/{MEMBER_DIR}")
            except Refused:
                continue
            try:
                src = _open_source(src_dir)
                try:
                    if _published(published, sha):
                        if _hash_fd(src) == sha:
                            return [(dst, container_dir(version), list(BIND_OPTIONS))]
                        raise Refused("vendor_cli_digest_mismatch")
                    if _copy_verified(src, dst, sha) and _published(published, sha):
                        return [(dst, container_dir(version), list(BIND_OPTIONS))]
                finally:
                    os.close(src)
            except (Refused, OSError) as e:
                print(f"vendor-cli: {name}: {getattr(e, 'code', 'unreadable')}", file=sys.stderr)
            finally:
                os.close(src_dir)
        return []
    except Exception as e:  # noqa: BLE001 — the profile is hostile: nothing it holds may stop the desktop
        print(f"vendor-cli: not provisioned: {getattr(e, 'code', type(e).__name__)}", file=sys.stderr)
        return []
