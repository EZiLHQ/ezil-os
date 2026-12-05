/**
 * The in-container helper (`FILES_SCRIPT`) against a REAL filesystem: the exact
 * command `filesCommand` builds, run through bash with python3, on a temp
 * directory pair standing in for `/workspace` and `/root`.
 *
 * This is where "the helper resolves every path with realpath and refuses what
 * is outside the root" is proved rather than asserted: a `..` segment, an
 * absolute path, a NUL byte, a symlink to `/etc/passwd` and a symlinked
 * directory to `/etc` all have a test, each with the code the app will show.
 *
 * python3 is REQUIRED, not optional: every desktop image ships it (the image's
 * own `supervise.py` runs on it), so a machine without it cannot run the
 * product's file surface either, and a skip here would be a false pass. CI's
 * worker job runs this on ubuntu-latest, which has python3.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FILES_CHUNK_BYTES,
  FILES_LIST_SCAN_MAX,
  FILES_MAX_FILE_BYTES,
  filesCommand,
  runFiles,
  type FilesExec,
  type FilesRequest,
  type FilesRoots,
} from './files';

const python = Bun.spawnSync(['python3', '--version'], { stdout: 'pipe', stderr: 'pipe' });
if (python.exitCode !== 0) {
  throw new Error(
    'python3 is required by this suite (the desktop image ships it, and the Files helper runs on it). '
      + 'Install python3 rather than letting this suite skip: a skipped helper test proves nothing.',
  );
}

/** Exactly what the Worker does: the built command, run by a shell, with the root env. */
const exec: FilesExec = (command, options) => {
  const result = Bun.spawnSync(['bash', '-c', command], {
    env: { ...process.env, ...options.env },
    timeout: options.timeout,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return Promise.resolve({ exitCode: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() });
};

let base = '';
let roots: FilesRoots;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const utf8 = (text: string) => new TextEncoder().encode(text);

/**
 * A fresh fixture per test: the suites below mutate what they read, and a list
 * assertion that depended on what an earlier put happened to leave behind would
 * be a test of test order, not of the helper.
 */
beforeEach(() => {
  base = base || mkdtempSync(join(tmpdir(), 'ezil-files-'));
  roots = { workspace: join(base, 'workspace'), home: join(base, 'home'), requireHydrated: false };
  for (const dir of [roots.workspace, roots.home]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(roots.workspace, { recursive: true });
  mkdirSync(roots.home, { recursive: true });
  mkdirSync(join(roots.workspace, 'docs'));
  writeFileSync(join(roots.workspace, 'hello.txt'), 'hello world');
  writeFileSync(join(roots.workspace, 'docs', 'q1.md'), '# q1');
  writeFileSync(join(roots.workspace, '.secret'), 'hidden');
  writeFileSync(join(roots.workspace, 'big.txt'), 'x'.repeat(200_000));
  // Escapes: a file symlink and a directory symlink, both off the root.
  symlinkSync('/etc/passwd', join(roots.workspace, 'escape.txt'));
  symlinkSync('/etc', join(roots.workspace, 'etc'));
  symlinkSync('hello.txt', join(roots.workspace, 'inside.txt'));
});

afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

const run = (request: FilesRequest) => runFiles(exec, request, roots);

describe('a workspace store that has not been hydrated', () => {
  it('🔴 refuses every op until the marker is there, and never answers from the empty mount', async () => {
    const wanting: FilesRoots = { ...roots, requireHydrated: true };
    const runWanting = (request: FilesRequest) => runFiles(exec, request, wanting);
    const listing: FilesRequest = { op: 'list', root: 'workspace', path: '', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' };
    const content = utf8('x');
    // The mount is empty until the restore writes the marker. Serving it would
    // show a folder that is not really there; writing into it would be lost.
    expect(await runWanting(listing)).toEqual({ ok: false, error: 'files_workspace_not_ready' });
    expect(await runWanting({ op: 'put', root: 'workspace', path: 'new.txt', mode: 'create', content: b64(content), sha256: sha(content) }))
      .toEqual({ ok: false, error: 'files_workspace_not_ready' });
    expect(existsSync(join(roots.workspace, 'new.txt'))).toBe(false);
    // `home` is never subject to the workspace's hydration.
    expect(await runWanting({ ...listing, root: 'home' })).toMatchObject({ ok: true });
    // The marker is what repo-open waits for, and it is what unblocks Files.
    writeFileSync(join(roots.workspace, '.ezil-hydrated.json'), '{}');
    expect(await runWanting(listing)).toMatchObject({ ok: true });
  });

  it('does not apply it when the root does not need it (a plain mount)', async () => {
    expect(await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' }))
      .toMatchObject({ ok: true });
  });
});

describe('list: a real directory, paged, sorted, filtered', () => {
  it('returns names, kinds and sizes; hides dotfiles by default; marks an escaping symlink', async () => {
    const answer = await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 200, sort: 'name', direction: 'asc', showHidden: false, filter: '' });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    expect(answer.total).toBe(6);
    expect(answer.entries.map(entry => entry.name)).toEqual(['big.txt', 'docs', 'escape.txt', 'etc', 'hello.txt', 'inside.txt']);
    // The absolute roots ride along, so the caller can hand Code an exact folder.
    expect(answer.roots).toEqual({ workspace: roots.workspace, home: roots.home });
    expect(answer.entries.find(entry => entry.name === 'docs')).toMatchObject({ kind: 'dir' });
    expect(answer.entries.find(entry => entry.name === 'escape.txt')).toMatchObject({ kind: 'symlink', outside: true });
    expect(answer.entries.find(entry => entry.name === 'inside.txt')).toMatchObject({ kind: 'symlink' });
    expect(answer.entries.some(entry => entry.name === '.secret')).toBe(false);
  });

  it('shows a dotfile only when asked, filters by name, and sorts by size both ways', async () => {
    const hidden = await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 200, sort: 'name', direction: 'asc', showHidden: true, filter: '' });
    expect(hidden.ok && hidden.entries.some(entry => entry.name === '.secret')).toBe(true);

    const filtered = await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 200, sort: 'name', direction: 'asc', showHidden: true, filter: 'SECRET' });
    expect(filtered.ok && filtered.entries.map(entry => entry.name)).toEqual(['.secret']);

    const ascending = await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 3, sort: 'size', direction: 'asc', showHidden: true, filter: '' });
    if (!ascending.ok) throw new Error(JSON.stringify(ascending));
    // Symlinks carry size 0 here (it is the link, not its target, that is listed).
    expect(ascending.entries.map(entry => entry.kind)).toEqual(['symlink', 'symlink', 'symlink']);
    expect(ascending.total).toBe(7);
    expect(ascending.entries).toHaveLength(3);
    const descending = await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 3, sort: 'size', direction: 'desc', showHidden: true, filter: '' });
    if (!descending.ok) throw new Error(JSON.stringify(descending));
    expect(descending.entries[0]!.name).toBe('big.txt');
  });

  it('a page past the end is an empty page, not an error', async () => {
    const answer = await run({ op: 'list', root: 'workspace', path: '', offset: 999, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' });
    expect(answer).toMatchObject({ ok: true, entries: [], offset: 999 });
  });

  it('🔴 counts hidden entries toward the scan bound, so a folder of dotfiles stops too', async () => {
    const dir = join(roots.workspace, 'dots');
    mkdirSync(dir);
    // One more entry than a listing may scan, and every one of them hidden.
    for (let i = 0; i <= FILES_LIST_SCAN_MAX; i += 1) writeFileSync(join(dir, `.f${i}`), '');
    const answer = await run({ op: 'list', root: 'workspace', path: 'dots', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' });
    // Nothing to show, but the scan stopped and said so — it did not walk them all.
    expect(answer).toMatchObject({ ok: true, entries: [], total: 0, scanTruncated: true });
  });

  it('refuses to list a file, and a path that is not there', async () => {
    expect(await run({ op: 'list', root: 'workspace', path: 'hello.txt', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' }))
      .toEqual({ ok: false, error: 'files_not_a_directory' });
    expect(await run({ op: 'list', root: 'workspace', path: 'nope', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' }))
      .toEqual({ ok: false, error: 'files_not_found' });
  });
});

describe('get: a bounded range with its own digest', () => {
  it('reads a range and reports the whole file size, so the app can page it', async () => {
    const answer = await run({ op: 'get', root: 'workspace', path: 'big.txt', offset: 1000, length: 5 });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    expect(answer).toMatchObject({ size: 200_000, offset: 1000, length: 5, content: btoa('xxxxx') });
    expect(answer.sha256).toBe(sha(utf8('xxxxx')));
  });

  it('carries a nanosecond version, so a same-second rewrite is still a new file', async () => {
    const before = await run({ op: 'get', root: 'workspace', path: 'hello.txt', offset: 0, length: FILES_CHUNK_BYTES });
    if (!before.ok) throw new Error(JSON.stringify(before));
    // The stamp is `mtime` at finer resolution: within the same second, never
    // a different one. Whole seconds alone cannot see a rewrite mid-download.
    expect(Math.abs(Number(before.mtimeNs) - before.mtime * 1e9)).toBeLessThan(1e9);
    // Chunks of one unchanged file all agree, which is what makes it a version.
    const tail = await run({ op: 'get', root: 'workspace', path: 'hello.txt', offset: 6, length: FILES_CHUNK_BYTES });
    if (!tail.ok) throw new Error(JSON.stringify(tail));
    expect(tail.mtimeNs).toBe(before.mtimeNs);
    // Same name, same size, same second — only the sub-second part moves.
    writeFileSync(join(roots.workspace, 'hello.txt'), 'HELLO WORLD');
    const after = await run({ op: 'get', root: 'workspace', path: 'hello.txt', offset: 0, length: FILES_CHUNK_BYTES });
    if (!after.ok) throw new Error(JSON.stringify(after));
    expect(after.size).toBe(before.size);
    expect(after.sha256).not.toBe(before.sha256);
    expect(BigInt(after.mtimeNs) > BigInt(before.mtimeNs)).toBe(true);
  });

  it('a range that runs past the end is clamped and says so by `length`', async () => {
    const answer = await run({ op: 'get', root: 'workspace', path: 'hello.txt', offset: 6, length: FILES_CHUNK_BYTES });
    expect(answer).toMatchObject({ ok: true, length: 5, content: btoa('world') });
  });

  it('reads an empty file as a zero-length chunk at offset 0', async () => {
    writeFileSync(join(roots.workspace, 'empty.txt'), '');
    expect(await run({ op: 'get', root: 'workspace', path: 'empty.txt', offset: 0, length: 1 }))
      .toMatchObject({ ok: true, path: 'empty.txt', size: 0, offset: 0, length: 0, content: '', sha256: sha(new Uint8Array(0)) });
  });

  it('refuses a directory, an offset past the end, and a file above the cap', async () => {
    expect(await run({ op: 'get', root: 'workspace', path: 'docs', offset: 0, length: 1 })).toEqual({ ok: false, error: 'files_not_a_file' });
    expect(await run({ op: 'get', root: 'workspace', path: 'hello.txt', offset: 99, length: 1 })).toEqual({ ok: false, error: 'files_invalid_request' });
    writeFileSync(join(roots.workspace, 'huge.bin'), '');
    truncateSync(join(roots.workspace, 'huge.bin'), FILES_MAX_FILE_BYTES + 1);
    expect(await run({ op: 'get', root: 'workspace', path: 'huge.bin', offset: 0, length: 1 })).toEqual({ ok: false, error: 'files_too_large' });
    rmSync(join(roots.workspace, 'huge.bin'));
  });
});

describe('put: create then append, each chunk proven by its digest', () => {
  it('writes exactly the bytes sent, across two calls, and stat returns the whole digest', async () => {
    const first = utf8('hello ');
    const second = utf8('files');
    expect(await run({ op: 'put', root: 'workspace', path: 'made.txt', mode: 'create', content: b64(first), sha256: sha(first) }))
      .toMatchObject({ ok: true, size: 6 });
    expect(await run({ op: 'put', root: 'workspace', path: 'made.txt', mode: 'append', content: b64(second), sha256: sha(second) }))
      .toMatchObject({ ok: true, size: 11 });
    expect(readFileSync(join(roots.workspace, 'made.txt'), 'utf8')).toBe('hello files');
    expect(await run({ op: 'stat', root: 'workspace', path: 'made.txt', sha256: true }))
      .toMatchObject({ ok: true, kind: 'file', size: 11, sha256: sha(utf8('hello files')) });
  });

  it('keeps its put lock OUT of the roots: a listing gains no entry from it', async () => {
    const made = utf8('locked');
    expect(await run({ op: 'put', root: 'workspace', path: 'lock-probe.txt', mode: 'create', content: b64(made), sha256: sha(made) }))
      .toMatchObject({ ok: true });
    const listed = await run({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 200, sort: 'name', direction: 'asc', showHidden: true, filter: '' });
    if (!listed.ok) throw new Error(JSON.stringify(listed));
    expect(listed.entries.map(entry => entry.name)).toContain('lock-probe.txt');
    expect(listed.entries.map(entry => entry.name).filter(name => name.includes('lock'))).toEqual(['lock-probe.txt']);
  });

  it('refuses a chunk whose digest does not match, and creates nothing', async () => {
    const answer = await run({ op: 'put', root: 'workspace', path: 'tampered.txt', mode: 'create', content: b64(utf8('tampered')), sha256: sha(utf8('different')) });
    expect(answer).toEqual({ ok: false, error: 'files_checksum_mismatch' });
    expect(existsSync(join(roots.workspace, 'tampered.txt'))).toBe(false);
  });

  it('🔴 create is exclusive, so a replacement stages its own name and moves it over', async () => {
    // Before this, `create` truncated: the first chunk of a replacement emptied
    // the file, and a timeout or digest failure on any later chunk left the
    // person with a partial upload where their document used to be.
    const whole = utf8('hello files');
    expect(await run({ op: 'put', root: 'workspace', path: 'hello.txt', mode: 'create', content: b64(whole), sha256: sha(whole) }))
      .toEqual({ ok: false, error: 'files_exists' });
    expect(readFileSync(join(roots.workspace, 'hello.txt'), 'utf8')).toBe('hello world');

    // What the app does instead: write the staged name, then swap it in.
    const staged = '.hello.txt.upload-abc123.part';
    const kept = '.hello.txt.old-def456.part';
    expect(await run({ op: 'put', root: 'workspace', path: staged, mode: 'create', content: b64(utf8('hello ')), sha256: sha(utf8('hello ')) }))
      .toMatchObject({ ok: true, size: 6 });
    // Half a replacement exists, and nothing points at it: the original is whole.
    expect(readFileSync(join(roots.workspace, 'hello.txt'), 'utf8')).toBe('hello world');
    expect(await run({ op: 'put', root: 'workspace', path: staged, mode: 'append', content: b64(utf8('files')), sha256: sha(utf8('files')) }))
      .toMatchObject({ ok: true, size: 11 });
    expect(await run({ op: 'move', root: 'workspace', from: 'hello.txt', to: kept, toRoot: 'workspace' }))
      .toMatchObject({ ok: true });
    expect(await run({ op: 'move', root: 'workspace', from: staged, to: 'hello.txt', toRoot: 'workspace' }))
      .toMatchObject({ ok: true });
    expect(await run({ op: 'delete', root: 'workspace', path: kept })).toMatchObject({ ok: true });
    expect(readFileSync(join(roots.workspace, 'hello.txt'), 'utf8')).toBe('hello files');
    expect(existsSync(join(roots.workspace, staged))).toBe(false);
  });

  it('creates a zero-byte file, which is what an empty upload is', async () => {
    const empty = new Uint8Array(0);
    // sha256 of the empty string: the digest a real client sends for zero bytes.
    expect(sha(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(await run({ op: 'put', root: 'workspace', path: 'empty.txt', mode: 'create', content: b64(empty), sha256: sha(empty) }))
      .toMatchObject({ ok: true, size: 0 });
    const answer = await run({ op: 'stat', root: 'workspace', path: 'empty.txt', sha256: true });
    expect(answer).toMatchObject({ ok: true, kind: 'file', size: 0, sha256: sha(empty) });
  });

  it('refuses to append to something that is not a regular file, and to grow past the cap', async () => {
    expect(await run({ op: 'put', root: 'workspace', path: 'nope.txt', mode: 'append', content: b64(utf8('a')), sha256: sha(utf8('a')) }))
      .toEqual({ ok: false, error: 'files_not_found' });
    expect(await run({ op: 'put', root: 'workspace', path: 'docs', mode: 'create', content: b64(utf8('a')), sha256: sha(utf8('a')) }))
      .toEqual({ ok: false, error: 'files_is_a_directory' });
    writeFileSync(join(roots.workspace, 'full.bin'), '');
    truncateSync(join(roots.workspace, 'full.bin'), FILES_MAX_FILE_BYTES);
    expect(await run({ op: 'put', root: 'workspace', path: 'full.bin', mode: 'append', content: b64(utf8('x')), sha256: sha(utf8('x')) }))
      .toEqual({ ok: false, error: 'files_too_large' });
    rmSync(join(roots.workspace, 'full.bin'));
  });

  it('🔴 refuses an existing FIFO as a create or append target, instead of opening it', async () => {
    const fifo = join(roots.workspace, 'pipe');
    expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
    // A create on a FIFO would block the write until the exec timeout, and an
    // append would do the same; both are refused before `os.open`.
    expect(await run({ op: 'put', root: 'workspace', path: 'pipe', mode: 'create', content: b64(utf8('x')), sha256: sha(utf8('x')) }))
      .toEqual({ ok: false, error: 'files_not_a_file' });
    expect(await run({ op: 'put', root: 'workspace', path: 'pipe', mode: 'append', content: b64(utf8('x')), sha256: sha(utf8('x')) }))
      .toEqual({ ok: false, error: 'files_not_a_file' });
    expect(lstatSync(fifo).isFIFO()).toBe(true);
  });

  it('cannot be used to write through the root: an empty path is refused', async () => {
    expect(await run({ op: 'put', root: 'workspace', path: '', mode: 'create', content: b64(utf8('x')), sha256: sha(utf8('x')) }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('🔴 refuses to digest a file above the cap, while stat without a digest still describes it', async () => {
    writeFileSync(join(roots.workspace, 'huge.bin'), '');
    truncateSync(join(roots.workspace, 'huge.bin'), FILES_MAX_FILE_BYTES + 1);
    expect(await run({ op: 'stat', root: 'workspace', path: 'huge.bin', sha256: true }))
      .toEqual({ ok: false, error: 'files_too_large' });
    expect(await run({ op: 'stat', root: 'workspace', path: 'huge.bin', sha256: false }))
      .toMatchObject({ ok: true, kind: 'file', size: FILES_MAX_FILE_BYTES + 1 });
    rmSync(join(roots.workspace, 'huge.bin'));
  });
});

describe('mkdir, move, delete', () => {
  it('creates one folder, refuses an existing one and a missing parent', async () => {
    expect(await run({ op: 'mkdir', root: 'workspace', path: 'new' })).toEqual({ ok: true, op: 'mkdir', path: 'new' });
    expect(await run({ op: 'mkdir', root: 'workspace', path: 'new' })).toEqual({ ok: false, error: 'files_exists' });
    expect(await run({ op: 'mkdir', root: 'workspace', path: 'missing/deep' })).toEqual({ ok: false, error: 'files_parent_missing' });
  });

  it('moves inside one root and across the two roots, and never overwrites', async () => {
    mkdirSync(join(roots.workspace, 'new'));
    writeFileSync(join(roots.workspace, 'new', 'a.txt'), 'a');
    expect(await run({ op: 'move', root: 'workspace', from: 'new/a.txt', to: 'new/b.txt', toRoot: 'workspace' }))
      .toEqual({ ok: true, op: 'move', from: 'new/a.txt', to: 'new/b.txt' });
    expect(await run({ op: 'move', root: 'workspace', from: 'new/b.txt', to: 'kept.txt', toRoot: 'home' }))
      .toEqual({ ok: true, op: 'move', from: 'new/b.txt', to: 'kept.txt' });
    expect(readFileSync(join(roots.home, 'kept.txt'), 'utf8')).toBe('a');
    writeFileSync(join(roots.home, 'other.txt'), 'other');
    expect(await run({ op: 'move', root: 'home', from: 'other.txt', to: 'kept.txt', toRoot: 'home' }))
      .toEqual({ ok: false, error: 'files_exists' });
    expect(await run({ op: 'move', root: 'workspace', from: 'new', to: 'new/deeper', toRoot: 'workspace' }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
    expect(await run({ op: 'move', root: 'workspace', from: 'gone.txt', to: 'x.txt', toRoot: 'home' }))
      .toEqual({ ok: false, error: 'files_not_found' });
  });

  it('deletes a file and a whole folder, and refuses the root itself', async () => {
    mkdirSync(join(roots.workspace, 'new', 'nested'), { recursive: true });
    writeFileSync(join(roots.workspace, 'new', 'nested', 'deep.txt'), 'deep');
    expect(await run({ op: 'delete', root: 'workspace', path: 'new' })).toEqual({ ok: true, op: 'delete', path: 'new' });
    expect(await run({ op: 'delete', root: 'workspace', path: 'new' })).toEqual({ ok: false, error: 'files_not_found' });
    expect(await run({ op: 'delete', root: 'workspace', path: '' })).toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('🔴 deletes and moves an in-root symlink as a LINK — the target survives untouched', async () => {
    // inside.txt -> hello.txt, both inside the root: the link is what goes.
    expect(await run({ op: 'delete', root: 'workspace', path: 'inside.txt' })).toEqual({ ok: true, op: 'delete', path: 'inside.txt' });
    expect(existsSync(join(roots.workspace, 'inside.txt'))).toBe(false);
    expect(readFileSync(join(roots.workspace, 'hello.txt'), 'utf8')).toBe('hello world');

    // A link to a DIRECTORY: unlinking it must not recursively remove the folder.
    symlinkSync('docs', join(roots.workspace, 'dirlink'));
    expect(await run({ op: 'delete', root: 'workspace', path: 'dirlink' })).toEqual({ ok: true, op: 'delete', path: 'dirlink' });
    expect(readFileSync(join(roots.workspace, 'docs', 'q1.md'), 'utf8')).toBe('# q1');

    // A dangling link is still an entry that can be deleted.
    symlinkSync('gone.txt', join(roots.workspace, 'dangling'));
    expect(await run({ op: 'delete', root: 'workspace', path: 'dangling' })).toEqual({ ok: true, op: 'delete', path: 'dangling' });

    // A move renames the link itself; the file it points at keeps its bytes and
    // its name.
    symlinkSync('hello.txt', join(roots.workspace, 'moved-link'));
    expect(await run({ op: 'move', root: 'workspace', from: 'moved-link', to: 'renamed-link', toRoot: 'workspace' }))
      .toEqual({ ok: true, op: 'move', from: 'moved-link', to: 'renamed-link' });
    expect(lstatSync(join(roots.workspace, 'renamed-link')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(roots.workspace, 'renamed-link'))).toBe('hello.txt');
    expect(readFileSync(join(roots.workspace, 'hello.txt'), 'utf8')).toBe('hello world');
  });
});

describe('confinement: the helper refuses every escape, whatever the spelling', () => {
  it('refuses `..` in a path the parser never sees (defence in depth)', async () => {
    // A hand-built request: `parseFilesRequest` would refuse this, and the route
    // never reaches here. The helper must refuse it too, on its own.
    expect(await run({ op: 'stat', root: 'workspace', path: '../home', sha256: false }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
    expect(await run({ op: 'list', root: 'workspace', path: 'docs/../../home', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('refuses an absolute path, so a caller cannot step out of a root by naming one', async () => {
    for (const path of ['/etc/passwd', '/root/.bashrc', '//etc/passwd']) {
      expect({ path, answer: await run({ op: 'stat', root: 'workspace', path, sha256: false }) })
        .toEqual({ path, answer: { ok: false, error: 'files_invalid_request' } });
    }
  });

  it('refuses a NUL byte and a control character in a name', async () => {
    expect(await run({ op: 'stat', root: 'workspace', path: 'a\u0000b', sha256: false }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
    expect(await run({ op: 'stat', root: 'workspace', path: 'a\u001fb', sha256: false }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('🔴 refuses a symlink that points at /etc/passwd — for stat, get, put, delete and move', async () => {
    const escape = 'escape.txt';
    expect(await run({ op: 'stat', root: 'workspace', path: escape, sha256: false }))
      .toEqual({ ok: false, error: 'files_outside_root' });
    expect(await run({ op: 'get', root: 'workspace', path: escape, offset: 0, length: 10 }))
      .toEqual({ ok: false, error: 'files_outside_root' });
    expect(await run({ op: 'put', root: 'workspace', path: escape, mode: 'create', content: b64(utf8('x')), sha256: sha(utf8('x')) }))
      .toEqual({ ok: false, error: 'files_outside_root' });
    expect(await run({ op: 'delete', root: 'workspace', path: escape }))
      .toEqual({ ok: false, error: 'files_outside_root' });
    expect(await run({ op: 'move', root: 'workspace', from: escape, to: 'moved.txt', toRoot: 'workspace' }))
      .toEqual({ ok: false, error: 'files_outside_root' });
    // The system file it pointed at is untouched.
    expect(readFileSync('/etc/passwd', 'utf8')).toContain('root:');
  });

  it('🔴 refuses to walk THROUGH a symlinked directory into /etc', async () => {
    for (const request of [
      { op: 'stat', root: 'workspace', path: 'etc/passwd', sha256: false },
      { op: 'list', root: 'workspace', path: 'etc', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' },
      { op: 'get', root: 'workspace', path: 'etc/hostname', offset: 0, length: 1 },
    ] as FilesRequest[]) {
      expect({ request, answer: await run(request) }).toEqual({ request, answer: { ok: false, error: 'files_outside_root' } });
    }
  });

  it('allows a symlink whose target is INSIDE the root — the rule is the target, not the link', async () => {
    expect(await run({ op: 'get', root: 'workspace', path: 'inside.txt', offset: 0, length: 5 }))
      .toMatchObject({ ok: true, content: btoa('hello') });
  });

  it('answers files_root_unavailable when a configured root is not there, rather than guessing', async () => {
    const missing: FilesRoots = { workspace: roots.workspace, home: join(base, 'not-mounted'), requireHydrated: false };
    expect(await runFiles(exec, { op: 'list', root: 'home', path: '', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' }, missing))
      .toEqual({ ok: false, error: 'files_root_unavailable' });
  });
});

describe('stat: the entry the caller named, never what a link points at', () => {
  it('🔴 reports an in-root symlink as a link — kind symlink, size 0 — as `list` does', async () => {
    const answer = await run({ op: 'stat', root: 'workspace', path: 'inside.txt', sha256: true });
    expect(answer).toMatchObject({ ok: true, path: 'inside.txt', kind: 'symlink', size: 0, symlink: true });
    // A digest is a REGULAR file's, and a link is not one: it is not invented.
    expect(answer.ok && 'sha256' in answer).toBe(false);
  });

  it('a regular file still reports its own kind, size and digest', async () => {
    const answer = await run({ op: 'stat', root: 'workspace', path: 'hello.txt', sha256: true });
    expect(answer).toMatchObject({ ok: true, kind: 'file', size: 11, symlink: false, sha256: sha(utf8('hello world')) });
  });
});

describe('the built command runs as one fixed program', () => {
  it('carries no absolute root in its arguments: the roots are environment only', () => {
    const plan = filesCommand({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' }, roots);
    expect(plan.command).not.toContain(roots.workspace);
    expect(plan.command).not.toContain(roots.home);
    expect(plan.env.EZIL_FILES_ROOT_WORKSPACE).toBe(roots.workspace);
  });
});
