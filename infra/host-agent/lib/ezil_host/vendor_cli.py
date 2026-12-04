"""Host-owned, digest-verified copy of the official Claude Code CLI the user installed.

The editor extensions dir sits on the profiles bind, mounted noexec (§3a.9), so the
official Claude Code extension cannot start its bundled CLI there (EACCES). The image
does not carry the vendor's program. Before each desktop start the host instead:

  * finds the program in the extension the user installed (either folder layout), walking
    the HOSTILE profiles tree one component at a time with no-follow opens (fsops);
  * copies it through a private host temporary file while hashing, and publishes it only
    if the digest equals the pinned official Linux x64 build, by atomic rename into a
    host-owned directory on the host root volume (never the data volume);
  * binds that directory read-only (exec allowed, nosuid, nodev) at the fixed path the
    image's claudeCode.claudeProcessWrapper runs (worker/claude-code/).

The profiles bind stays noexec and the guest never gets a writable or profile-backed
executable. A missing, changed or unreadable source only leaves the bind out: the desktop
still starts and the wrapper tells the user what to do.
"""
import hashlib
import os
import stat
import sys

from .fsops import FILE_FLAGS, Refused, open_dir_below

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


def store_dir(cfg):
    return os.path.join(cfg.stateDir, "vendor-cli", "claude-code", VERSION)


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
        h = hashlib.sha256()
        while chunk := os.read(fd, 1 << 20):
            h.update(chunk)
        return h.hexdigest() == SHA256
    finally:
        os.close(fd)


def _copy_verified(src_dir_fd, dst_dir):
    """Copy MEMBER below src_dir_fd into dst_dir/MEMBER through a private temp file.
    True only when the published file has the pinned digest."""
    st = os.stat(MEMBER, dir_fd=src_dir_fd, follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES:
        raise Refused("vendor_cli_source_not_regular")
    fd = os.open(MEMBER, FILE_FLAGS, dir_fd=src_dir_fd)
    tmp = os.path.join(dst_dir, f".{MEMBER}.{os.getpid()}.tmp")
    out = None
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or (fst.st_ino, fst.st_dev) != (st.st_ino, st.st_dev):
            raise Refused("vendor_cli_source_changed")
        out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        h, total = hashlib.sha256(), 0
        while chunk := os.read(fd, 1 << 20):
            total += len(chunk)
            if total > MAX_BYTES:
                raise Refused("vendor_cli_source_too_large")
            h.update(chunk)
            os.write(out, chunk)
        if h.hexdigest() != SHA256:
            raise Refused("vendor_cli_digest_mismatch")
        os.fchmod(out, 0o755)
        os.fsync(out)
        os.close(out)
        out = None
        os.rename(tmp, os.path.join(dst_dir, MEMBER))
        dfd = os.open(dst_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
        return True
    finally:
        if out is not None:
            os.close(out)
        os.close(fd)
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def provision(cfg):
    """Return the extra bind for the verified CLI, or [] (never raises)."""
    dst = store_dir(cfg)
    try:
        os.makedirs(dst, mode=0o755, exist_ok=True)
        if not _published(os.path.join(dst, MEMBER)):
            for name in SOURCES:
                try:
                    src = open_dir_below(cfg.dataMount, f"profiles/code-server-extensions/{name}/{MEMBER_DIR}")
                except Refused:
                    continue
                try:
                    if _copy_verified(src, dst):
                        break
                except (Refused, OSError) as e:
                    print(f"vendor-cli: {name}: {getattr(e, 'code', 'unreadable')}", file=sys.stderr)
                finally:
                    os.close(src)
            if not _published(os.path.join(dst, MEMBER)):
                return []
        return [(dst, CONTAINER_DIR, list(BIND_OPTIONS))]
    except (Refused, OSError) as e:
        print(f"vendor-cli: not provisioned: {getattr(e, 'code', type(e).__name__)}", file=sys.stderr)
        return []
