"""Host-owned, digest-verified copy of the official Codex extension's native tree.

The official Codex extension (openai.chatgpt, linux-x64) spawns `bin/linux-x86_64/codex`
from its own install folder, and that tree also holds helper programs and shared
libraries (rg, bwrap, the code-mode and voice hosts, GStreamer). On the noexec profiles
bind (§3a.9) none of it can run or be mapped executable. Its only path override,
`chatgpt.cliExecutable`, is application-scoped and documented as development-only, so it
is not used. Before each start of a computer's own desktop the host instead:

  * walks the extension the user installed (gallery or direct VSIX folder name) with
    no-follow opens and checks every file the pinned manifest names
    (vendor_codex_manifest.json, generated from the official Open VSX VSIX) by digest;
  * keeps a copy per computer and generation (vendor_cli's lease-keyed store), rebuilt
    through a private temporary tree with complete writes and a re-hash of every file
    before the atomic rename, and bound only while the user's installed tree still matches;
  * binds that copy read-only (exec allowed, nosuid, nodev) over the extension's own
    bin/linux-x86_64 directory, so the vendor's unchanged code finds its programs where it
    always looks. The rest of the profile stays noexec.

Nothing is redistributed: the bytes are the user's own install. Another version (Open VSX
only publishes pre-releases of this extension) is not bound until its manifest is added;
the vendor then reports its own launch error, as without this module.

Managed Codex panel (docs/MANAGED-CODEX-PANEL-CONTRACT.md §1, §3): in the published copy the
vendor's `codex` is stored as `codex.vendor`, and `codex` is the EZiL wrapper, next to the relay
(codex_guest.py: both constants pinned by sha256, written into the private temp tree before the
atomic rename). With no managed socket the wrapper execs codex.vendor with the same argv and
environment (minus the EZiL boot credentials), so the user's own Codex runs as before. A stored tree
is reused only while every manifest file (at its published name) and both EZiL files match.
"""
import hashlib
import json
import os
import secrets
import shutil
import stat
import sys

from . import codex_guest, vendor_cli
from .fsops import DIR_FLAGS, FILE_FLAGS, Refused, open_dir_below

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor_codex_manifest.json"), encoding="utf-8") as _f:
    MANIFEST = json.load(_f)
VERSION = MANIFEST["version"]
TREE = MANIFEST["tree"]
DIRS = tuple(MANIFEST["dirs"])
FILES = tuple((f["path"], int(f["mode"], 8), f["size"], f["sha256"]) for f in MANIFEST["files"])
SOURCES = (f"openai.chatgpt-{VERSION}-linux-x64", f"openai.chatgpt-{VERSION}")
CONTAINER_EXTENSIONS = "/var/lib/ezil-profiles/code-server-extensions"
BIND_OPTIONS = ["ro", "nosuid", "nodev"]


def store_dir(cfg, computer_id, generation):
    claude = vendor_cli.store_dir(cfg, computer_id, generation)   # validates the lease identity
    return os.path.join(os.path.dirname(os.path.dirname(claude)), "codex", VERSION)


def published_name(rel):
    """Where a manifest file sits in the published tree: the vendor's `codex` becomes codex.vendor."""
    return codex_guest.VENDOR_NAME if rel == codex_guest.WRAPPER_NAME else rel


def _extras():
    """The EZiL files of the published tree, each checked against its pin; Refused if a constant was changed."""
    names = {published_name(rel) for rel, _m, _s, _d in FILES}
    for name, mode, data, pin in codex_guest.EXTRAS:
        if codex_guest.digest(data) != pin:
            raise Refused("vendor_codex_guest_digest_mismatch", name)
        if name in names or "/" in name:
            raise Refused("vendor_codex_guest_name_taken", name)
    return codex_guest.EXTRAS


def vendor_binary(cfg, computer_id, generation):
    """The host path of the published vendor binary (what the managed runtime runs)."""
    return os.path.join(store_dir(cfg, computer_id, generation), codex_guest.VENDOR_NAME)


def guest_ready(cfg, computer_id, generation):
    """True when the published tree has the pinned wrapper and relay and a root-owned 0755 codex.vendor. A cheap
    check for every tick: the vendor binary's digest was verified when the tree was published (provision)."""
    try:
        root = os.open(store_dir(cfg, computer_id, generation), DIR_FLAGS)
    except (OSError, Refused):
        return False
    try:
        for name, mode, _data, pin in codex_guest.EXTRAS:
            fd = os.open(name, FILE_FLAGS, dir_fd=root)
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != mode \
                        or vendor_cli._hash_fd(fd) != pin:
                    return False
            finally:
                os.close(fd)
        st = os.stat(codex_guest.VENDOR_NAME, dir_fd=root, follow_symlinks=False)
        return stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o755
    except (OSError, Refused):
        return False
    finally:
        os.close(root)


def _open_dir_at(fd, rel):
    """rel below the open directory fd, one no-follow component at a time (fd stays open)."""
    cur = os.dup(fd)
    for comp in [c for c in rel.split("/") if c]:
        if comp in (".", ".."):
            os.close(cur)
            raise Refused("vendor_codex_bad_path", rel)
        try:
            nxt = os.open(comp, DIR_FLAGS, dir_fd=cur)
        except OSError as e:
            os.close(cur)
            raise Refused("vendor_codex_not_a_real_directory", rel) from e
        os.close(cur)
        cur = nxt
    return cur


def _open_file_at(root_fd, rel, size):
    """The regular file rel below root_fd, never through a link, of exactly `size` bytes."""
    parent, name = os.path.split(rel)
    dfd = _open_dir_at(root_fd, parent)
    try:
        st = os.stat(name, dir_fd=dfd, follow_symlinks=False)
        if not stat.S_ISREG(st.st_mode) or st.st_size != size:
            raise Refused("vendor_codex_source_not_regular", rel)
        fd = os.open(name, FILE_FLAGS, dir_fd=dfd)
    finally:
        os.close(dfd)
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or (fst.st_ino, fst.st_dev) != (st.st_ino, st.st_dev):
        os.close(fd)
        raise Refused("vendor_codex_source_changed", rel)
    return fd


def _verify_source(src_fd):
    for rel, _mode, size, digest in FILES:
        fd = _open_file_at(src_fd, rel, size)
        try:
            if vendor_cli._hash_fd(fd) != digest:
                raise Refused("vendor_codex_digest_mismatch", rel)
        finally:
            os.close(fd)


def _published(dst):
    """The stored tree, accepted only if every manifest file (at its published name) and every
    EZiL file (codex_guest.EXTRAS) is a root-owned regular file with its mode and pinned digest."""
    try:
        extras = _extras()
        root = os.open(dst, DIR_FLAGS)
    except (OSError, Refused):
        return False
    try:
        expected = [(published_name(rel), mode, size, digest) for rel, mode, size, digest in FILES]
        expected += [(name, mode, len(data), pin) for name, mode, data, pin in extras]
        for rel, mode, size, digest in expected:
            try:
                fd = _open_file_at(root, rel, size)
            except (Refused, OSError):
                return False
            try:
                st = os.fstat(fd)
                if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != mode or vendor_cli._hash_fd(fd) != digest:
                    return False
            finally:
                os.close(fd)
        return True
    finally:
        os.close(root)


def _write_new(path, mode, chunks, digest, rel):
    """Write a new private file from `chunks`, check the bytes hash to `digest`, set `mode`, fsync, then re-hash
    the file as written. Refused on any mismatch."""
    out = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        h = hashlib.sha256()
        for chunk in chunks:
            h.update(chunk)
            vendor_cli._write_all(out, chunk)
        if h.hexdigest() != digest:
            raise Refused("vendor_codex_digest_mismatch", rel)
        os.fchmod(out, mode)
        os.fsync(out)
    finally:
        os.close(out)
    check = os.open(path, FILE_FLAGS)
    try:
        if vendor_cli._hash_fd(check) != digest:
            raise Refused("vendor_codex_copy_corrupt", rel)
    finally:
        os.close(check)


def _copy_tree(src_fd, dst):
    """Copy every manifest file (at its published name) and the EZiL wrapper and relay into a
    private temp tree, re-hash each written file, then publish the tree by rename. True only on a
    verified publication."""
    extras = _extras()          # a changed wrapper or relay constant: nothing is published
    parent = os.path.dirname(dst)
    tmp = os.path.join(parent, f".codex.{secrets.token_hex(8)}.tmp")
    os.mkdir(tmp, 0o700)
    try:
        for rel in DIRS:
            os.makedirs(os.path.join(tmp, rel), mode=0o755, exist_ok=True)
        for rel, mode, size, digest in FILES:
            src = _open_file_at(src_fd, rel, size)

            def chunks(src=src, size=size, rel=rel):
                total = 0
                while chunk := os.read(src, 1 << 20):
                    total += len(chunk)
                    if total > size:
                        raise Refused("vendor_codex_source_changed", rel)
                    yield chunk
            try:
                _write_new(os.path.join(tmp, published_name(rel)), mode, chunks(), digest, rel)
            finally:
                os.close(src)
        for name, mode, data, pin in extras:
            _write_new(os.path.join(tmp, name), mode, [data], pin, name)
        for rel in DIRS:
            os.chmod(os.path.join(tmp, rel), 0o755)
        os.chmod(tmp, 0o755)
        shutil.rmtree(dst, ignore_errors=True)
        os.rename(tmp, dst)
        pfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(pfd)
        finally:
            os.close(pfd)
        return True
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def provision(cfg, lease):
    """Return the extra bind for this computer's verified Codex tree, or [] (never raises)."""
    try:
        computer_id, generation = lease.get("computerId"), lease.get("generation")
        dst = store_dir(cfg, computer_id, generation)
        os.makedirs(os.path.dirname(dst), mode=0o755, exist_ok=True)
        vendor_cli._drop_others(cfg, (computer_id, f"g{generation}"))
        for name in SOURCES:
            try:
                src = open_dir_below(cfg.dataMount, f"profiles/code-server-extensions/{name}/{TREE}")
            except Refused:
                continue
            try:
                if _published(dst):
                    _verify_source(src)
                elif not _copy_tree(src, dst):
                    continue
                if _published(dst):
                    return [(dst, f"{CONTAINER_EXTENSIONS}/{name}/{TREE}", list(BIND_OPTIONS))]
            except (Refused, OSError) as e:
                print(f"vendor-codex: {name}: {getattr(e, 'code', 'unreadable')}", file=sys.stderr)
            finally:
                os.close(src)
        return []
    except (Refused, OSError) as e:
        print(f"vendor-codex: not provisioned: {getattr(e, 'code', type(e).__name__)}", file=sys.stderr)
        return []
