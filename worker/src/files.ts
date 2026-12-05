/**
 * `POST /sandbox/:name/files/<op>` — browse and manage the files of a RUNNING
 * Cloudflare computer, for the shell's Files app (issue #455).
 *
 * Pure (runtime-free) helpers, factored out of `index.ts` like `./repo-open` and
 * `./twen` so the contract runs under plain `bun test`. The route and the
 * Durable Object method that wire them are in `index.ts` (`handleFiles`,
 * `EzilSandboxDO.files`).
 *
 * ## Why not `/project-files/*`
 *
 * `/project-files/*` is a flat R2 key store over the shared workspace bucket
 * (`./project-files.ts`). Computer state in that bucket is kept as checkpoint
 * archives under `<computerId>/…` (`./system-persist.ts`), not one object per
 * file, so listing keys does not produce a file tree; and `parseProjectFilesKey`
 * accepts any key with no per-user or per-computer scoping, so forwarding a
 * client-chosen prefix would expose other users' data. Files therefore reads
 * the LIVE computer through this signed, fixed-shape route instead.
 *
 * ## Wire contract (the OS server is the only caller)
 *
 *   POST /sandbox/<name>/files/<list|stat|get|put|mkdir|move|delete>
 *        signed v2 (`x-ezil-auth`), no query, JSON body
 *
 * Every body names ONE root — `"workspace"` or `"home"` — and a path RELATIVE
 * to it. The absolute root comes from the Worker's own configuration
 * (`repoOpenRoot(env).path`, else `REPO_OPEN_UNMOUNTED_ROOT`, and
 * `EZIL_FILES_HOME_ROOT`), never from the request, so a caller cannot name an
 * arbitrary prefix. An absolute client path, `..`, `.`, an empty segment, a
 * NUL byte, a backslash, a control character, a lone surrogate, more than 64
 * segments or more than 4096 bytes is `files_invalid_request` — checked here
 * and again inside the computer, because two independent checks is the point.
 *
 *   list   {root, path, offset?, limit?, sort?, direction?, showHidden?, filter?}
 *          → {ok, path, entries, total, offset, scanTruncated}
 *   stat   {root, path, sha256?}
 *          → {ok, path, kind, size, mtime, mode, symlink, sha256?}   kind is
 *            `symlink` (size 0) for a link, as `list` reports it; `sha256` is
 *            only a regular file's
 *   get    {root, path, offset, length}
 *          → {ok, path, size, mtime, mtimeNs, offset, length, sha256,
 *             content:<base64>}   `mtimeNs` is the version stamp a caller checks
 *            across chunks: decimal digits, exact, because whole seconds miss
 *            a same-second rewrite
 *   put    {root, path, mode:'create'|'append', content:<base64>, sha256:<hex>}
 *          → {ok, path, size, mtime}   `create` is EXCLUSIVE (`files_exists` on
 *            an existing entry); a replacement stages its own name and moves it
 *            over the destination once every chunk is written
 *   mkdir  {root, path}                → {ok, path}
 *   (any op on `workspace` answers `files_workspace_not_ready`, 409, while the
 *    workspace store has not been hydrated — the mount is empty until then)
 *   move   {root, from, to, toRoot?}   → {ok, from, to}
 *   delete {root, path}                → {ok, path}
 *
 * Failures are `{ok:false, error:<one of FILES_ERRORS>}` with the HTTP status
 * `filesStatus` maps. 413 is `files_too_large`, never a truncated body: the
 * helper measures the file before it reads or writes a byte, and a `get` whose
 * requested range crosses `FILES_MAX_FILE_BYTES` is refused the same way — a
 * `stat` that asks for a digest included, because hashing reads the whole file.
 *
 * A `get` that starts at the end of the file (`offset === size`) answers
 * `length: 0` with empty `content`: that is how an empty file is read, and the
 * only answer where a zero length is legal.
 *
 * ## The helper
 *
 * The route runs ONE fixed Python program, `FILES_SCRIPT`, sent as an `exec`
 * argument: nothing the caller sends is ever interpolated into a command, and
 * the caller never names a program. The program:
 *
 *   1. resolves the root with `realpath`, then resolves every path with
 *      `realpath` (or, for a path that does not exist yet, its parent) and
 *      refuses anything that is not under that root — so `..`, a symlinked
 *      directory and a symlink pointing at `/etc` are all refused, whatever
 *      spelling they arrived in. `delete` and `move` then act on the spelling
 *      the caller used, not on the resolved target, so an in-root symlink is
 *      the entry removed or renamed and never the file it points at;
 *   2. refuses a root that is not a directory (`files_root_unavailable`);
 *   3. bounds what it does: `FILES_MAX_FILE_BYTES` for a whole read/upload,
 *      `FILES_CHUNK_BYTES` per `get`/`put` call, `FILES_LIST_SCAN_MAX` entries
 *      scanned per listing;
 *   4. prints exactly one `ezil-files:<json>` line and exits 0 — a container
 *      failure or a traceback is never a success, because a missing result line
 *      parses to null and `runFiles` answers `files_failed`.
 *
 * Content crosses the boundary base64-encoded in the body and again in one argv
 * token for the helper (a here-string would be bounded by the same limit), so a
 * chunk is `FILES_CHUNK_BYTES` of raw bytes — 64 KiB encoded, comfortably under
 * Linux's 128 KiB `MAX_ARG_STRLEN`. Reads and uploads are therefore CHUNKED:
 * the OS server sends `offset`/`length` for a read and `create` then `append`
 * for an upload, and verifies each chunk's SHA-256 (the app side) and the
 * assembled size (both sides). A chunk whose digest does not match is
 * `files_checksum_mismatch`, never written.
 *
 * ## Concurrency
 *
 * Every `get`/`put` chunk runs in a session of its own (`ownSessionExec`), like
 * repo-open, so a large upload never queues behind the Durable Object's own
 * probes. A file that changes between chunks is detected by `mtime`/`size` on
 * the next `get` (`files_changed`) rather than silently stitched together; an
 * upload that races another writer is last-writer-wins per chunk, documented
 * here rather than pretended otherwise.
 *
 * ## AWS
 *
 * An AWS computer's container is not reachable from this Worker, and this
 * route does not pretend it is: the answer is the named refusal
 * `files_unsupported_provider` (409), which the app shows. It never hangs.
 */

/** Every operation this route implements. */
export const FILES_OPS = ['list', 'stat', 'get', 'put', 'mkdir', 'move', 'delete'] as const;
export type FilesOp = (typeof FILES_OPS)[number];

/** The closed set of answer codes. Every one is in `PUBLIC_ERROR_CODES`. */
export const FILES_ERRORS = [
  'files_checksum_mismatch',
  'files_changed',
  'files_exists',
  'files_failed',
  'files_invalid_request',
  'files_is_a_directory',
  'files_no_space',
  'files_not_a_directory',
  'files_not_a_file',
  'files_not_found',
  'files_outside_root',
  'files_parent_missing',
  'files_permission_denied',
  'files_root_unavailable',
  'files_runtime_not_running',
  'files_timeout',
  'files_too_large',
  'files_unsupported_provider',
  'files_workspace_not_ready',
] as const;
export type FilesError = (typeof FILES_ERRORS)[number];

/** Largest signed body this route reads: one base64 chunk plus its keys. */
export const FILES_MAX_BODY_BYTES = 128 * 1024;
/**
 * Raw bytes per `get` and `put` call: 64 KiB, which is 87 381 base64 characters
 * — under Linux's 128 KiB `MAX_ARG_STRLEN`, with room for the JSON body around
 * it, and exactly dividing `FILES_MAX_FILE_BYTES` into 128 chunks.
 */
export const FILES_CHUNK_BYTES = 64 * 1024;
/** The largest file Files reads or writes in one operation. Above it: 413, never a truncated body. */
export const FILES_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Entries a listing scans before it stops and says so (`scanTruncated`). */
export const FILES_LIST_SCAN_MAX = 5_000;
/** Default and largest page a listing returns. */
export const FILES_LIST_DEFAULT_LIMIT = 200;
export const FILES_LIST_MAX_LIMIT = 500;
/** One path's bounds, matching the helper. */
export const FILES_MAX_PATH_BYTES = 4_096;
export const FILES_MAX_SEGMENTS = 64;
export const FILES_MAX_SEGMENT_BYTES = 255;
/**
 * The computer's home folder when the Worker is not told otherwise. The
 * computer runs as root (`start-neko.sh`'s `HOME="${HOME:-/root}"`).
 */
export const FILES_HOME_ROOT = '/root';
/** Short ops finish long before this; a move or a recursive delete may not. */
export const FILES_EXEC_TIMEOUT_MS = 20_000;
export const FILES_MUTATE_TIMEOUT_MS = 60_000;
/** The one fixed helper. Positional args: `<op> <base64(json payload)> [<base64 content>]`. */
export const FILES_SCRIPT = String.raw`
import base64, binascii, errno, fcntl, hashlib, json, os, shutil, stat, sys, tempfile

def emit(value):
    sys.stdout.write('ezil-files:' + json.dumps(value, separators=(',', ':'), sort_keys=True) + '\n')
    sys.exit(0)

def fail(code):
    emit({'ok': False, 'error': code})

def bytes_of(text):
    if not isinstance(text, str):
        fail('files_invalid_request')
    try:
        return text.encode('utf-8')
    except UnicodeEncodeError:
        fail('files_invalid_request')

def fail_errno(exc):
    code = getattr(exc, 'errno', None)
    if code == errno.ENOENT:
        fail('files_not_found')
    if code in (errno.EACCES, errno.EPERM, errno.EROFS):
        fail('files_permission_denied')
    if code in (errno.EEXIST, errno.ENOTEMPTY):
        fail('files_exists')
    if code == errno.ENOTDIR:
        fail('files_not_a_directory')
    if code == errno.EISDIR:
        fail('files_is_a_directory')
    if code == errno.ENOSPC or code == getattr(errno, 'EDQUOT', errno.ENOSPC):
        fail('files_no_space')
    if code in (errno.ENAMETOOLONG, errno.EINVAL):
        fail('files_invalid_request')
    fail('files_failed')

def safe_rel(value):
    raw = bytes_of(value)
    if len(raw) > 4096:
        return None
    if value == '':
        return ''
    if value.startswith('/') or value.endswith('/'):
        return None
    parts = value.split('/')
    if len(parts) > 64:
        return None
    for part in parts:
        if part in ('', '.', '..'):
            return None
        if len(bytes_of(part)) > 255:
            return None
        for ch in part:
            code = ord(ch)
            if code < 32 or code == 127 or ch == '\\':
                return None
    return value

def root_of(name):
    if name not in ('workspace', 'home'):
        fail('files_invalid_request')
    path = os.environ.get('EZIL_FILES_ROOT_' + name.upper()) or ''
    if not path.startswith('/') or not os.path.isdir(path):
        fail('files_root_unavailable')
    # An r2-binding workspace is EMPTY until the restore writes its marker, and
    # the restore then replaces the mount: reading it would show a folder that
    # is not really there, and writing into it would be lost. repo-open refuses
    # the same way, and for the same reason.
    if name == 'workspace' and os.environ.get('EZIL_FILES_REQUIRE_HYDRATED') == '1':
        if not os.path.isfile(os.path.join(path, '.ezil-hydrated.json')):
            fail('files_workspace_not_ready')
    return os.path.realpath(path)

def inside(base, path):
    return path == base or path.startswith(base + os.sep)

def lexical(base, rel):
    """The path the caller NAMED under base, before realpath follows anything.

    resolve() proves the target of that spelling is inside the root; delete and
    move then act on THIS spelling, so an in-root symlink is the entry removed
    or renamed and never what it points at.
    """
    return base if rel == '' else os.path.join(base, rel)

def resolve(name, rel):
    clean = safe_rel(rel)
    if clean is None:
        fail('files_invalid_request')
    base = root_of(name)
    target = base if clean == '' else os.path.join(base, clean)
    if os.path.lexists(target):
        real = os.path.realpath(target)
    else:
        parent = os.path.dirname(target)
        if not os.path.isdir(parent):
            fail('files_parent_missing')
        real = os.path.join(os.path.realpath(parent), os.path.basename(target))
    if not inside(base, real):
        fail('files_outside_root')
    return clean, real, base

def kind_of(mode):
    if stat.S_ISDIR(mode):
        return 'dir'
    if stat.S_ISREG(mode):
        return 'file'
    return 'other'

def describe(path, name, base):
    info = os.lstat(path)
    link = stat.S_ISLNK(info.st_mode)
    out = {'name': name, 'kind': 'symlink' if link else kind_of(info.st_mode),
           'size': 0 if link else int(info.st_size), 'mtime': int(info.st_mtime)}
    if link and not inside(base, os.path.realpath(path)):
        out['outside'] = True
    return out

def integer(request, key, default):
    value = request.get(key, default)
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        fail('files_invalid_request')
    return value

def needed(request, key):
    if key not in request:
        fail('files_invalid_request')
    return request[key]

def op_list(request):
    rel, real, base = resolve(needed(request, 'root'), needed(request, 'path'))
    if not os.path.lexists(real):
        fail('files_not_found')
    if not os.path.isdir(real):
        fail('files_not_a_directory')
    scan_max = integer(request, 'scanMax', 5000)
    limit = integer(request, 'limit', 200)
    offset = integer(request, 'offset', 0)
    sort = request.get('sort', 'name')
    direction = request.get('direction', 'asc')
    if sort not in ('name', 'size', 'modified') or direction not in ('asc', 'desc'):
        fail('files_invalid_request')
    wanted = request.get('filter', '')
    if not isinstance(wanted, str):
        fail('files_invalid_request')
    hidden = bool(request.get('showHidden', False))
    found = []
    truncated = False
    scanned = 0
    try:
        with os.scandir(real) as scan:
            for entry in scan:
                # EVERY entry counts toward scan_max, hidden or not: a directory
                # full of dotfiles must stop at the same bound as any other.
                if scanned >= scan_max:
                    truncated = True
                    break
                scanned += 1
                if not hidden and entry.name.startswith('.'):
                    continue
                found.append(entry)
    except OSError as exc:
        fail_errno(exc)
    items = [describe(entry.path, entry.name, base) for entry in found]
    if wanted != '':
        needle = wanted.lower()
        items = [item for item in items if needle in item['name'].lower()]
    if sort == 'name':
        items.sort(key=lambda item: item['name'], reverse=(direction == 'desc'))
    elif sort == 'size':
        items.sort(key=lambda item: (item['size'], item['name']), reverse=(direction == 'desc'))
    else:
        items.sort(key=lambda item: (item['mtime'], item['name']), reverse=(direction == 'desc'))
    roots = {}
    for name in ('workspace', 'home'):
        value = os.environ.get('EZIL_FILES_ROOT_' + name.upper()) or ''
        if value.startswith('/'):
            roots[name] = value
    emit({'ok': True, 'path': rel, 'entries': items[offset:offset + limit], 'total': len(items),
          'offset': offset, 'scanTruncated': truncated, 'roots': roots})

def op_stat(request):
    rel, real, base = resolve(needed(request, 'root'), needed(request, 'path'))
    # Describe the entry the caller NAMED, not what a link points at: an in-root
    # symlink is kind=symlink with size 0 here, exactly as a listing reports it,
    # and the symlink field is therefore always truthful. resolve() above still
    # proves the target is inside the root before anything else is read.
    target = lexical(base, rel)
    info = os.lstat(target)
    link = stat.S_ISLNK(info.st_mode)
    answer = {'ok': True, 'path': rel, 'kind': 'symlink' if link else kind_of(info.st_mode),
              'size': 0 if link else int(info.st_size),
              'mtime': int(info.st_mtime), 'mode': int(stat.S_IMODE(info.st_mode)),
              'symlink': link}
    if bool(request.get('sha256', False)) and stat.S_ISREG(info.st_mode):
        # The cap covers EVERY read of a file, a digest included: hashing a
        # multi-gigabyte file would otherwise hold the exec session to its
        # timeout and read far more than any other operation may.
        if int(info.st_size) > integer(request, 'maxFile', 0):
            fail('files_too_large')
        digest = hashlib.sha256()
        with open(real, 'rb') as handle:
            for block in iter(lambda: handle.read(262144), b''):
                digest.update(block)
        answer['sha256'] = digest.hexdigest()
    emit(answer)

def op_get(request):
    rel, real, _base = resolve(needed(request, 'root'), needed(request, 'path'))
    info = os.lstat(real)
    if not stat.S_ISREG(info.st_mode):
        fail('files_not_a_file')
    size = int(info.st_size)
    if size > integer(request, 'maxFile', 0):
        fail('files_too_large')
    offset = integer(request, 'offset', 0)
    length = integer(request, 'length', 0)
    if length < 1 or offset > size:
        fail('files_invalid_request')
    length = min(length, size - offset)
    with open(real, 'rb') as handle:
        handle.seek(offset)
        data = handle.read(length)
    if len(data) != length:
        fail('files_changed')
    emit({'ok': True, 'path': rel, 'size': size, 'mtime': int(info.st_mtime),
          'mtimeNs': str(int(info.st_mtime_ns)), 'offset': offset,
          'length': length, 'sha256': hashlib.sha256(data).hexdigest(),
          'content': base64.b64encode(data).decode('ascii')})

def mutation_guard():
    """One MUTATION at a time, ACROSS exec sessions.

    Every mutating op below is check-then-act: does the destination exist, is
    the file over the cap, is this name free. Two overlapping requests would
    each read the same "before" state, and the later one would then truncate the
    first writer's file, push the total past the cap, or replace the file the
    first move had just put there. Each call runs in its own session, so the
    only place they can agree on an order is the filesystem: this lock file.
    It lives in the temp directory, never in a root, so it is not a folder entry
    the app could show or the person could delete. Closing the handle releases
    it, and so does the process exiting.
    """
    path = os.path.join(tempfile.gettempdir(), 'ezil-files-mutate.lock')
    try:
        return os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError as exc:
        fail_errno(exc)

def guard_hold(guard):
    try:
        fcntl.flock(guard, fcntl.LOCK_EX)
    except OSError:
        # A filesystem without flock still gets the checks; refusing every
        # mutation on it would be worse than the race this lock narrows.
        pass

def discard_partial(target):
    """Remove what a FAILED cross-device copy left at the destination."""
    try:
        if os.path.isdir(target) and not os.path.islink(target):
            shutil.rmtree(target, ignore_errors=True)
        elif os.path.lexists(target):
            os.unlink(target)
    except OSError:
        pass

def op_put(request, content):
    rel, real, _base = resolve(needed(request, 'root'), needed(request, 'path'))
    if rel == '':
        fail('files_invalid_request')
    mode = request.get('mode')
    if mode not in ('create', 'append'):
        fail('files_invalid_request')
    # The bytes and their digest are checked before any state is read: a bad
    # chunk must not take the lock, let alone reach the file.
    try:
        data = base64.b64decode(content, validate=True)
    except (binascii.Error, ValueError):
        fail('files_invalid_request')
    expected = request.get('sha256')
    if not isinstance(expected, str) or hashlib.sha256(data).hexdigest() != expected:
        fail('files_checksum_mismatch')
    if len(data) == 0 and mode == 'append':
        fail('files_invalid_request')
    limited = integer(request, 'maxFile', 0)
    guard = mutation_guard()
    try:
        guard_hold(guard)
        if os.path.isdir(real):
            fail('files_is_a_directory')
        info = os.lstat(real) if os.path.lexists(real) else None
        size = int(info.st_size) if info is not None else 0
        if info is not None and not stat.S_ISREG(info.st_mode):
            # A FIFO would block the write until its timeout, and a device node
            # would receive the uploaded bytes instead of a regular file.
            fail('files_not_a_file')
        if mode == 'create' and info is not None:
            # EXCLUSIVE: a chunked upload is several calls and cannot be atomic,
            # so truncating here would let a later timeout, checksum mismatch or
            # full disk leave a partial file where the original was. A
            # replacement writes its own name and moves it over the destination
            # once it is whole.
            fail('files_exists')
        if mode == 'append' and info is None:
            fail('files_not_found')
        start = size if mode == 'append' else 0
        if start + len(data) > limited:
            fail('files_too_large')
        # create is exclusive AT THE OPEN as well: O_EXCL is what makes two
        # racing first chunks answer files_exists instead of truncating each
        # other between the check above and this line.
        flags = os.O_WRONLY | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0)
        flags = flags | (os.O_APPEND if mode == 'append' else os.O_EXCL)
        try:
            handle = os.open(real, flags, 0o644)
        except OSError as exc:
            fail_errno(exc)
        try:
            view = memoryview(data)
            while len(view) > 0:
                written = os.write(handle, view)
                view = view[written:]
            os.fsync(handle)
        except OSError as exc:
            os.close(handle)
            fail_errno(exc)
        os.close(handle)
        after = os.lstat(real)
        emit({'ok': True, 'path': rel, 'size': int(after.st_size), 'mtime': int(after.st_mtime)})
    finally:
        os.close(guard)

def op_mkdir(request):
    rel, real, _base = resolve(needed(request, 'root'), needed(request, 'path'))
    if rel == '':
        fail('files_exists')
    if os.path.lexists(real):
        fail('files_exists')
    if not os.path.isdir(os.path.dirname(real)):
        fail('files_parent_missing')
    try:
        os.mkdir(real, 0o755)
    except OSError as exc:
        fail_errno(exc)
    emit({'ok': True, 'path': rel})

def op_move(request):
    from_rel, _from_real, from_base = resolve(needed(request, 'root'), needed(request, 'from'))
    to_root = request.get('toRoot') or request.get('root')
    to_rel, target_real, to_base = resolve(to_root, needed(request, 'to'))
    if from_rel == '' or to_rel == '':
        fail('files_invalid_request')
    # Rename the entry the caller named, never what a symlink points at:
    # resolve() already proved both spellings land inside their roots.
    source = lexical(from_base, from_rel)
    target = lexical(to_base, to_rel)
    guard = mutation_guard()
    try:
        guard_hold(guard)
        if not os.path.lexists(source):
            fail('files_not_found')
        # Under the lock, this check and the rename that follows are one step:
        # a second move cannot claim the same absent destination in between and
        # be replaced by this one.
        if os.path.lexists(target):
            fail('files_exists')
        if not os.path.islink(source) and os.path.isdir(source) and inside(os.path.realpath(source), target_real):
            fail('files_invalid_request')
        if not os.path.isdir(os.path.dirname(target)):
            fail('files_parent_missing')
        try:
            os.rename(source, target)
        except OSError as exc:
            if exc.errno == errno.EXDEV:
                try:
                    shutil.move(source, target)
                except OSError as moved:
                    # A cross-device move copies first, so a failure part way
                    # through can leave a HALF destination while the source is
                    # still there. Remove what this call wrote: otherwise a retry
                    # answers files_exists for a file nobody finished.
                    if os.path.lexists(source):
                        discard_partial(target)
                    fail_errno(moved)
            else:
                fail_errno(exc)
        emit({'ok': True, 'from': from_rel, 'to': to_rel})
    finally:
        os.close(guard)

def op_delete(request):
    rel, _real, base = resolve(needed(request, 'root'), needed(request, 'path'))
    if rel == '':
        fail('files_invalid_request')
    # Remove the entry the caller named. Deleting an in-root symlink unlinks
    # the LINK; removing what it points at would destroy a file the person never
    # asked to delete. A link whose target is outside the root is still refused,
    # above, by resolve().
    target = lexical(base, rel)
    info = os.lstat(target)
    try:
        if stat.S_ISDIR(info.st_mode):
            shutil.rmtree(target)
        else:
            os.unlink(target)
    except OSError as exc:
        fail_errno(exc)
    emit({'ok': True, 'path': rel})

def run():
    if len(sys.argv) < 3:
        fail('files_invalid_request')
    op = sys.argv[1]
    try:
        payload = base64.b64decode(sys.argv[2], validate=True)
        request = json.loads(payload.decode('utf-8'))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        fail('files_invalid_request')
    if not isinstance(request, dict):
        fail('files_invalid_request')
    if op == 'put':
        if len(sys.argv) < 4:
            fail('files_invalid_request')
        op_put(request, sys.argv[3])
    elif op == 'list':
        op_list(request)
    elif op == 'stat':
        op_stat(request)
    elif op == 'get':
        op_get(request)
    elif op == 'mkdir':
        op_mkdir(request)
    elif op == 'move':
        op_move(request)
    elif op == 'delete':
        op_delete(request)
    else:
        fail('files_invalid_request')

try:
    run()
except SystemExit:
    raise
except OSError as failure:
    fail_errno(failure)
except Exception:
    fail('files_failed')
`;

/**
 * The one root a request may name. Both are server-resolved absolute paths.
 */
export interface FilesRoots {
  /** The mounted workspace (`repoOpenRoot`), or `REPO_OPEN_UNMOUNTED_ROOT`. */
  workspace: string;
  /** The computer's home folder (`FILES_HOME_ROOT` unless configured). */
  home: string;
  /**
   * The workspace's own hydration requirement, carried from `repoOpenRoot`.
   * An r2-binding workspace is empty until `.ezil-hydrated.json` exists, and it
   * is the restore that writes it: reading the empty mount shows a folder that
   * is not there, and writing into it would be replaced by the restore. `home`
   * is never subject to it.
   */
  requireHydrated: boolean;
}
export type FilesRoot = 'workspace' | 'home';

export type FilesSort = 'name' | 'size' | 'modified';
export type FilesDirection = 'asc' | 'desc';

export interface FilesEntry {
  name: string;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mtime: number;
  /** A symlink whose resolved target is outside the root: shown, never followed. */
  outside?: true;
}

export type FilesRequest =
  | { op: 'list'; root: FilesRoot; path: string; offset: number; limit: number; sort: FilesSort; direction: FilesDirection; showHidden: boolean; filter: string }
  | { op: 'stat'; root: FilesRoot; path: string; sha256: boolean }
  | { op: 'get'; root: FilesRoot; path: string; offset: number; length: number }
  | { op: 'put'; root: FilesRoot; path: string; mode: 'create' | 'append'; content: string; sha256: string }
  | { op: 'mkdir'; root: FilesRoot; path: string }
  | { op: 'move'; root: FilesRoot; from: string; to: string; toRoot: FilesRoot }
  | { op: 'delete'; root: FilesRoot; path: string };

export interface FilesListAnswer {
  ok: true; op: 'list'; path: string; entries: FilesEntry[]; total: number; offset: number; scanTruncated: boolean;
  /**
   * The absolute roots this Worker resolved, for a caller that must hand Code
   * an exact folder (`code-folder`). A NAME->path map, never a path from the
   * request: `workspace` is what repo-open mounts and `home` the computer's own
   * home. Omitted per root when it is not configured.
   */
  roots: { workspace?: string; home?: string };
}
export interface FilesStatAnswer {
  ok: true; op: 'stat'; path: string; kind: 'file' | 'dir' | 'symlink' | 'other'; size: number; mtime: number; mode: number; symlink: boolean; sha256?: string;
}
export interface FilesGetAnswer {
  ok: true; op: 'get'; path: string; size: number; mtime: number;
  /**
   * `mtime` at nanosecond resolution, as decimal digits: one file version for a
   * whole chunked read. A string because the value is past
   * `Number.MAX_SAFE_INTEGER`, and a rounded version stamp is not a version.
   */
  mtimeNs: string;
  offset: number; length: number; sha256: string; content: string;
}
export interface FilesPutAnswer {
  ok: true; op: 'put'; path: string; size: number; mtime: number;
}
export interface FilesPathAnswer {
  ok: true; op: 'mkdir' | 'delete'; path: string;
}
export interface FilesMoveAnswer {
  ok: true; op: 'move'; from: string; to: string;
}
export type FilesAnswer =
  | FilesListAnswer | FilesStatAnswer | FilesGetAnswer | FilesPutAnswer | FilesPathAnswer | FilesMoveAnswer
  | { ok: false; error: FilesError };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const isRoot = (value: unknown): value is FilesRoot => value === 'workspace' || value === 'home';
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const NANOS = /^(0|[1-9][0-9]*)$/;

/**
 * A path RELATIVE to a root, or null. No absolute path, no `.`/`..`/empty
 * segment, no NUL or other control character, no backslash, no lone surrogate,
 * at most 64 segments of at most 255 bytes and 4096 bytes in all. Spaces and
 * any well-formed Unicode are kept exactly: a file name is bytes, so there is
 * no NFC normalisation here or in the helper.
 */
export function filesRelativePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.startsWith('/') || value.endsWith('/')) return null;
  const encoder = new TextEncoder();
  if (encoder.encode(value).length > FILES_MAX_PATH_BYTES) return null;
  const segments = value.split('/');
  if (segments.length > FILES_MAX_SEGMENTS) return null;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (encoder.encode(segment).length > FILES_MAX_SEGMENT_BYTES) return null;
    for (let i = 0; i < segment.length; i += 1) {
      const code = segment.charCodeAt(i);
      if (code < 0x20 || code === 0x7f || code === 0x5c) return null;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = segment.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return null;
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return null;
      }
    }
  }
  return value;
}

/**
 * The root itself, for a listing or a stat of the whole root. Same grammar as
 * `filesRelativePath` but the empty path is allowed — and is the ONLY way to
 * name a root, because every other path is relative to it.
 */
export function filesRootPath(value: unknown): string | null {
  return value === '' ? '' : filesRelativePath(value);
}

/** True when a base64 string decodes to exactly `bytes` bytes (and is canonical). */
export function filesBase64Bytes(value: unknown, bytes: number): value is string {
  if (typeof value !== 'string' || !BASE64.test(value)) return false;
  if (value.length !== Math.ceil(bytes / 3) * 4) return false;
  try {
    return atob(value).length === bytes;
  } catch {
    return false;
  }
}

/** Exact key set: one unknown key is a refused request, never ignored. */
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return keys.every(key => required.includes(key) || optional.includes(key))
    && required.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

export interface ParsedFilesRequest {
  ok: true; request: FilesRequest;
}
export interface RefusedFilesRequest {
  ok: false; error: 'files_invalid_request';
}

/**
 * Parse ONE request body for `op`. Strict: an unknown key, a missing key, a
 * wrong type or a path that is not plain is `files_invalid_request`; nothing is
 * coerced. The caps are checked here as well as in the helper.
 */
export function parseFilesRequest(op: string, raw: unknown): ParsedFilesRequest | RefusedFilesRequest {
  const refused: RefusedFilesRequest = { ok: false, error: 'files_invalid_request' };
  if (!isRecord(raw)) return refused;
  switch (op) {
    case 'list': {
      if (!exactKeys(raw, ['root', 'path'], ['offset', 'limit', 'sort', 'direction', 'showHidden', 'filter'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const path = filesRootPath(raw.path);
      if (path === null) return refused;
      const offset = raw.offset === undefined ? 0 : raw.offset;
      const limit = raw.limit === undefined ? FILES_LIST_DEFAULT_LIMIT : raw.limit;
      const sort = raw.sort === undefined ? 'name' : raw.sort;
      const direction = raw.direction === undefined ? 'asc' : raw.direction;
      const showHidden = raw.showHidden === undefined ? false : raw.showHidden;
      const filter = raw.filter === undefined ? '' : raw.filter;
      if (!isCount(offset)) return refused;
      if (!isCount(limit) || limit < 1 || limit > FILES_LIST_MAX_LIMIT) return refused;
      if (sort !== 'name' && sort !== 'size' && sort !== 'modified') return refused;
      if (direction !== 'asc' && direction !== 'desc') return refused;
      if (typeof showHidden !== 'boolean') return refused;
      if (typeof filter !== 'string' || filter.length > 256) return refused;
      return { ok: true, request: { op: 'list', root: raw.root, path, offset, limit, sort, direction, showHidden, filter } };
    }
    case 'stat': {
      if (!exactKeys(raw, ['root', 'path'], ['sha256'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const path = filesRootPath(raw.path);
      if (path === null) return refused;
      if (raw.sha256 !== undefined && typeof raw.sha256 !== 'boolean') return refused;
      return { ok: true, request: { op: 'stat', root: raw.root, path, sha256: raw.sha256 === true } };
    }
    case 'get': {
      if (!exactKeys(raw, ['root', 'path', 'offset', 'length'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const path = filesRelativePath(raw.path);
      if (path === null) return refused;
      if (!isCount(raw.offset) || !isCount(raw.length)) return refused;
      if (raw.length < 1 || raw.length > FILES_CHUNK_BYTES) return refused;
      if (raw.offset + raw.length > FILES_MAX_FILE_BYTES) return refused;
      return { ok: true, request: { op: 'get', root: raw.root, path, offset: raw.offset, length: raw.length } };
    }
    case 'put': {
      if (!exactKeys(raw, ['root', 'path', 'mode', 'content', 'sha256'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const path = filesRelativePath(raw.path);
      if (path === null) return refused;
      if (raw.mode !== 'create' && raw.mode !== 'append') return refused;
      const bytes = filesDecodedChunkBytes(raw.content);
      // A zero-byte CREATE is how an empty file is made; an empty APPEND writes nothing.
      if (bytes < 0 || bytes > FILES_CHUNK_BYTES || (bytes === 0 && raw.mode === 'append')) return refused;
      if (!filesBase64Bytes(raw.content, bytes)) return refused;
      if (typeof raw.sha256 !== 'string' || !SHA256_HEX.test(raw.sha256)) return refused;
      return { ok: true, request: { op: 'put', root: raw.root, path, mode: raw.mode, content: raw.content, sha256: raw.sha256 } };
    }
    case 'mkdir': {
      if (!exactKeys(raw, ['root', 'path'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const path = filesRelativePath(raw.path);
      if (path === null) return refused;
      return { ok: true, request: { op: 'mkdir', root: raw.root, path } };
    }
    case 'move': {
      if (!exactKeys(raw, ['root', 'from', 'to'], ['toRoot'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const from = filesRelativePath(raw.from);
      const to = filesRelativePath(raw.to);
      if (from === null || to === null) return refused;
      const toRoot = raw.toRoot === undefined ? raw.root : raw.toRoot;
      if (!isRoot(toRoot)) return refused;
      return { ok: true, request: { op: 'move', root: raw.root, from, to, toRoot } };
    }
    case 'delete': {
      if (!exactKeys(raw, ['root', 'path'])) return refused;
      if (!isRoot(raw.root)) return refused;
      const path = filesRelativePath(raw.path);
      if (path === null) return refused;
      return { ok: true, request: { op: 'delete', root: raw.root, path } };
    }
    default:
      return refused;
  }
}

/** The number of bytes a base64 chunk decodes to, without trusting it. */
function filesDecodedChunkBytes(value: unknown): number {
  if (typeof value !== 'string' || !BASE64.test(value)) return -1;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

/** Base64 of a UTF-8 string, so a file name with any script survives the argv token. */
export function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** POSIX single-quote a value for a bash command line. */
export function filesShq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The exec for one operation. The script and every argument are single-quoted
 * constants and bounds; the caller's OWN strings ride inside the base64 payload,
 * so nothing it sends is ever shell syntax. `content` is a second base64 token
 * only for `put`.
 */
export function filesCommand(request: FilesRequest, roots: FilesRoots): { command: string; env: Record<string, string>; timeout: number } {
  const payload: Record<string, unknown> = { root: request.root, maxFile: FILES_MAX_FILE_BYTES, scanMax: FILES_LIST_SCAN_MAX };
  if (request.op === 'move') {
    payload.from = request.from;
    payload.to = request.to;
    payload.toRoot = request.toRoot;
  } else {
    payload.path = request.path;
  }
  if (request.op === 'list') {
    payload.offset = request.offset;
    payload.limit = request.limit;
    payload.sort = request.sort;
    payload.direction = request.direction;
    payload.showHidden = request.showHidden;
    payload.filter = request.filter;
  } else if (request.op === 'stat') {
    payload.sha256 = request.sha256;
  } else if (request.op === 'get') {
    payload.offset = request.offset;
    payload.length = request.length;
  } else if (request.op === 'put') {
    payload.mode = request.mode;
    payload.sha256 = request.sha256;
  }
  const encoded = base64Utf8(JSON.stringify(payload));
  const args = ['python3', '-I', '-c', filesShq(FILES_SCRIPT), filesShq(request.op), filesShq(encoded)];
  if (request.op === 'put') args.push(filesShq(request.content));
  return {
    command: `${args.join(' ')}`,
    env: {
      EZIL_FILES_ROOT_WORKSPACE: roots.workspace,
      EZIL_FILES_ROOT_HOME: roots.home,
      EZIL_FILES_REQUIRE_HYDRATED: roots.requireHydrated ? '1' : '0',
    },
    timeout: request.op === 'move' || request.op === 'delete' || request.op === 'mkdir' ? FILES_MUTATE_TIMEOUT_MS : FILES_EXEC_TIMEOUT_MS,
  };
}

const RESULT_PREFIX = 'ezil-files:';

/** The helper's single result line, or null when there is none or it is not strict JSON. */
export function parseFilesLine(stdout: string): unknown {
  const line = stdout.split('\n').filter(item => item.startsWith(RESULT_PREFIX)).pop();
  if (!line) return null;
  try {
    return JSON.parse(line.slice(RESULT_PREFIX.length));
  } catch {
    return null;
  }
}

/**
 * Turn the helper's line into a trusted answer for `op`. Every field is checked;
 * anything unexpected is `files_failed` rather than a half-trusted object.
 */
export function parseFilesAnswer(op: FilesOp, stdout: string): FilesAnswer {
  const raw = parseFilesLine(stdout);
  if (!isRecord(raw)) return { ok: false, error: 'files_failed' };
  if (raw.ok === false) {
    return typeof raw.error === 'string' && (FILES_ERRORS as readonly string[]).includes(raw.error)
      ? { ok: false, error: raw.error as FilesError }
      : { ok: false, error: 'files_failed' };
  }
  const failed: FilesAnswer = { ok: false, error: 'files_failed' };
  if (raw.ok !== true) return failed;
  const path = filesRootPath(raw.path);
  switch (op) {
    case 'list': {
      if (path === null || !Array.isArray(raw.entries) || !isCount(raw.total) || !isCount(raw.offset)) return failed;
      if (typeof raw.scanTruncated !== 'boolean') return failed;
      const entries: FilesEntry[] = [];
      for (const entry of raw.entries) {
        if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '' || entry.name.includes('/')
          || entry.name === '.' || entry.name === '..' || !isCount(entry.size) || !isCount(entry.mtime)) return failed;
        if (entry.kind !== 'file' && entry.kind !== 'dir' && entry.kind !== 'symlink' && entry.kind !== 'other') return failed;
        entries.push({
          name: entry.name, kind: entry.kind, size: entry.size, mtime: entry.mtime,
          ...(entry.outside === true ? { outside: true as const } : {}),
        });
      }
      const roots: { workspace?: string; home?: string } = {};
      if (raw.roots !== undefined) {
        if (!isRecord(raw.roots)) return failed;
        for (const [key, value] of Object.entries(raw.roots)) {
          if (key !== 'workspace' && key !== 'home') return failed;
          if (typeof value !== 'string' || !value.startsWith('/') || value.length > FILES_MAX_PATH_BYTES
            || value.includes('\u0000') || value.startsWith('//')) return failed;
          roots[key] = value;
        }
      }
      return { ok: true, op: 'list', path, entries, total: raw.total, offset: raw.offset, scanTruncated: raw.scanTruncated, roots };
    }
    case 'stat': {
      if (path === null || (raw.kind !== 'file' && raw.kind !== 'dir' && raw.kind !== 'symlink' && raw.kind !== 'other')
        || !isCount(raw.size) || !isCount(raw.mtime) || !isCount(raw.mode) || typeof raw.symlink !== 'boolean') return failed;
      if (raw.sha256 !== undefined && (typeof raw.sha256 !== 'string' || !SHA256_HEX.test(raw.sha256))) return failed;
      return {
        ok: true, op: 'stat', path, kind: raw.kind, size: raw.size, mtime: raw.mtime, mode: raw.mode,
        symlink: raw.symlink, ...(raw.sha256 === undefined ? {} : { sha256: raw.sha256 }),
      };
    }
    case 'get': {
      if (path === null || !isCount(raw.size) || !isCount(raw.mtime) || !isCount(raw.offset) || !isCount(raw.length)) return failed;
      // A zero length is the answer to a read that begins at the end of the file
      // — the only case it is legal in, and how an empty file is read.
      if (raw.length === 0 && raw.offset !== raw.size) return failed;
      if (typeof raw.mtimeNs !== 'string' || !NANOS.test(raw.mtimeNs)) return failed;
      if (typeof raw.sha256 !== 'string' || !SHA256_HEX.test(raw.sha256)
        || typeof raw.content !== 'string' || !filesBase64Bytes(raw.content, raw.length)) return failed;
      return { ok: true, op: 'get', path, size: raw.size, mtime: raw.mtime, mtimeNs: raw.mtimeNs, offset: raw.offset, length: raw.length, sha256: raw.sha256, content: raw.content };
    }
    case 'put': {
      if (path === null || !isCount(raw.size) || !isCount(raw.mtime)) return failed;
      return { ok: true, op: 'put', path, size: raw.size, mtime: raw.mtime };
    }
    case 'mkdir':
    case 'delete': {
      if (path === null) return failed;
      return { ok: true, op, path };
    }
    case 'move': {
      const from = filesRelativePath(raw.from);
      const to = filesRelativePath(raw.to);
      if (from === null || to === null) return failed;
      return { ok: true, op: 'move', from, to };
    }
    default:
      return failed;
  }
}

/** HTTP status for each answer. The caller's own request being wrong is a 4xx; the computer failing is a 502. */
export function filesStatus(error: FilesError): number {
  switch (error) {
    case 'files_invalid_request':
      return 400;
    case 'files_outside_root':
    case 'files_permission_denied':
      return 403;
    case 'files_not_found':
      return 404;
    case 'files_too_large':
      return 413;
    case 'files_changed':
    case 'files_checksum_mismatch':
    case 'files_exists':
    case 'files_is_a_directory':
    case 'files_not_a_directory':
    case 'files_not_a_file':
    case 'files_parent_missing':
    case 'files_root_unavailable':
    case 'files_runtime_not_running':
    case 'files_unsupported_provider':
    case 'files_workspace_not_ready':
      return 409;
    case 'files_timeout':
      return 504;
    case 'files_no_space':
      return 507;
    default:
      return 502;
  }
}

export type FilesExec = (
  command: string,
  options: { env: Record<string, string>; timeout: number; origin: 'internal' },
) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;

/**
 * Run one operation on a computer known to be running. Only stdout's result
 * line is read; stderr is never read, logged or returned, because it can carry
 * a path the caller did not get to see.
 */
export async function runFiles(exec: FilesExec, request: FilesRequest, roots: FilesRoots): Promise<FilesAnswer> {
  if (!roots.workspace.startsWith('/') || !roots.home.startsWith('/')) return { ok: false, error: 'files_root_unavailable' };
  const plan = filesCommand(request, roots);
  let stdout: string;
  try {
    const result = await exec(plan.command, { env: plan.env, timeout: plan.timeout, origin: 'internal' });
    // A timed-out command is killed, so its stdout carries no answer: 124 is
    // `timeout`'s own SIGTERM and 137 the SIGKILL after it, which is how
    // `repo-open` reads them too. Callers need the distinction — a timed-out
    // `put` may or may not have written — so it is not an ordinary failure.
    if (result.exitCode === 124 || result.exitCode === 137) return { ok: false, error: 'files_timeout' };
    stdout = result.exitCode === 0 ? result.stdout ?? '' : '';
  } catch (err) {
    // The exec session can also abort instead of reporting a code.
    const name = err instanceof Error ? err.name : '';
    return { ok: false, error: name === 'TimeoutError' || name === 'AbortError' ? 'files_timeout' : 'files_failed' };
  }
  return parseFilesAnswer(request.op, stdout);
}

/**
 * The Durable Object's half: refuse a stopped computer (an exec would
 * cold-start it), then operate. `running` is the object's own check, made under
 * its runtime lock like `runningContainerFetch`'s.
 */
export async function filesWhenRunning(deps: {
  running: () => Promise<boolean>;
  touch: () => void;
  exec: FilesExec;
}, request: FilesRequest, roots: FilesRoots): Promise<FilesAnswer> {
  if (!(await deps.running())) return { ok: false, error: 'files_runtime_not_running' };
  deps.touch();
  return runFiles(deps.exec, request, roots);
}
