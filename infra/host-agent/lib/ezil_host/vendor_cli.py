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
"""
import hashlib
import os
import secrets
import shutil
import stat
import sys

from .fsops import FILE_FLAGS, Refused, open_dir_below
from .lease import UUID_RE

VERSION = "2.1.334"
SHA256 = "38f89b5acce0c658cd0145adb53b27bcd26fa046f068d858f2df98c9f0467b05"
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


def store_dir(cfg, computer_id, generation):
    if not (isinstance(computer_id, str) and UUID_RE.fullmatch(computer_id)):
        raise Refused("vendor_cli_bad_computer")
    if not (type(generation) is int and generation >= 0):
        raise Refused("vendor_cli_bad_generation")
    return os.path.join(root_dir(cfg), computer_id, f"g{generation}", "claude-code", VERSION)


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


def _published(path):
    """The stored copy, accepted only as a root-owned regular 0755 file of the pinned digest."""
    try:
        fd = os.open(path, FILE_FLAGS)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o755:
            return False
        return _hash_fd(fd) == SHA256
    except Refused:
        return False
    finally:
        os.close(fd)


def _copy_verified(src_fd, dst_dir):
    """Copy the open source into dst_dir/MEMBER through a private temp file that is
    re-hashed before the atomic replace. True only on a verified publication."""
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
        if h.hexdigest() != SHA256:
            raise Refused("vendor_cli_digest_mismatch")
        os.fchmod(out, 0o755)
        os.fsync(out)
        os.close(out)
        out = None
        check = os.open(tmp, FILE_FLAGS)
        try:
            if _hash_fd(check) != SHA256:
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


def provision(cfg, lease):
    """Return the extra bind for this computer's verified CLI, or [] (never raises)."""
    try:
        computer_id, generation = lease.get("computerId"), lease.get("generation")
        dst = store_dir(cfg, computer_id, generation)
        os.makedirs(dst, mode=0o755, exist_ok=True)
        _drop_others(cfg, (computer_id, f"g{generation}"))
        published = os.path.join(dst, MEMBER)
        for name in SOURCES:
            try:
                src_dir = open_dir_below(cfg.dataMount, f"profiles/code-server-extensions/{name}/{MEMBER_DIR}")
            except Refused:
                continue
            try:
                src = _open_source(src_dir)
                try:
                    if _published(published):
                        if _hash_fd(src) == SHA256:
                            return [(dst, CONTAINER_DIR, list(BIND_OPTIONS))]
                        raise Refused("vendor_cli_digest_mismatch")
                    if _copy_verified(src, dst) and _published(published):
                        return [(dst, CONTAINER_DIR, list(BIND_OPTIONS))]
                finally:
                    os.close(src)
            except (Refused, OSError) as e:
                print(f"vendor-cli: {name}: {getattr(e, 'code', 'unreadable')}", file=sys.stderr)
            finally:
                os.close(src_dir)
        return []
    except (Refused, OSError) as e:
        print(f"vendor-cli: not provisioned: {getattr(e, 'code', type(e).__name__)}", file=sys.stderr)
        return []
