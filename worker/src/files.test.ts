/**
 * `./files.ts` — the pure half of `POST /sandbox/:name/files/:op`.
 *
 * Path grammar, request parsing, the command's shape (nothing the caller sends
 * is ever shell syntax), the strict answer parser, the status map and the two
 * "never reached the computer" rules. The helper's own behaviour against a real
 * filesystem is `files-helper.test.ts`; the route table is
 * `files-route.test.ts`; the real image is `files.container.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'bun:test';

import {
  FILES_CHUNK_BYTES,
  FILES_ERRORS,
  FILES_LIST_DEFAULT_LIMIT,
  FILES_MAX_BODY_BYTES,
  FILES_MAX_FILE_BYTES,
  filesCommand,
  filesRelativePath,
  filesRootPath,
  filesStatus,
  filesWhenRunning,
  parseFilesAnswer,
  parseFilesRequest,
  runFiles,
  type FilesExec,
  type FilesRequest,
  type FilesRoots,
} from './files';

const ROOTS: FilesRoots = { workspace: '/workspace', home: '/root', requireHydrated: false };
const SHA = 'a'.repeat(64);
const b64 = (text: string) => btoa(text);
/** Every argv token that decodes as base64-then-JSON: the command carries exactly one. */
const payloads = (command: string): Array<Record<string, unknown>> =>
  [...command.matchAll(/'([A-Za-z0-9+/=]{16,})'/g)].flatMap(match => {
    try {
      const bytes = Uint8Array.from(atob(match[1]!), char => char.charCodeAt(0));
      const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? [value as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
const CHUNK = b64('hello');

describe('filesRelativePath — one path, relative to ONE root, and nothing else', () => {
  it('keeps an ordinary relative path, spaces and any well-formed Unicode exactly as sent', () => {
    expect(filesRelativePath('notes.txt')).toBe('notes.txt');
    expect(filesRelativePath('docs/2026/q1 report.pdf')).toBe('docs/2026/q1 report.pdf');
    expect(filesRelativePath('фото/зима.png')).toBe('фото/зима.png');
    expect(filesRelativePath('a.b.c')).toBe('a.b.c');
  });

  it('refuses an absolute path, so a caller cannot name a root at all', () => {
    expect(filesRelativePath('/etc/passwd')).toBeNull();
    expect(filesRelativePath('/')).toBeNull();
  });

  it('refuses `..`, `.` and an empty segment in every spelling', () => {
    for (const path of ['..', '../home', 'a/../b', 'a/..', './a', 'a/.', 'a//b', 'a/', '']) {
      expect({ path, value: filesRelativePath(path) }).toEqual({ path, value: null });
    }
  });

  it('refuses a NUL byte and every other control character', () => {
    expect(filesRelativePath('a\u0000b')).toBeNull();
    expect(filesRelativePath('a\u0001b')).toBeNull();
    expect(filesRelativePath('a\u001fb')).toBeNull();
    expect(filesRelativePath('a\u007fb')).toBeNull();
  });

  it('refuses a backslash: a Windows-style path is a mistake here, not a file name', () => {
    expect(filesRelativePath('a\\b')).toBeNull();
  });

  it('refuses a lone surrogate, which could not be a UTF-8 file name', () => {
    expect(filesRelativePath('a\ud800b')).toBeNull();
    expect(filesRelativePath('a\udc00b')).toBeNull();
    expect(filesRelativePath('a\ud83d\ude00b')).toBe('a\ud83d\ude00b');
  });

  it('bounds segments, segments-in-path and total bytes', () => {
    expect(filesRelativePath('a'.repeat(255))).toBe('a'.repeat(255));
    expect(filesRelativePath('a'.repeat(256))).toBeNull();
    expect(filesRelativePath(new Array(65).fill('a').join('/'))).toBeNull();
    expect(filesRelativePath(new Array(64).fill('a').join('/'))).not.toBeNull();
    expect(filesRelativePath(new Array(65).fill('a'.repeat(100)).join('/'))).toBeNull();
  });

  it('allows the empty path ONLY where a root itself is meant (list and stat)', () => {
    expect(filesRootPath('')).toBe('');
    expect(filesRootPath('docs')).toBe('docs');
    expect(filesRootPath('../x')).toBeNull();
    expect(filesRelativePath('')).toBeNull();
  });
});

describe('parseFilesRequest — strict, per-op, and never coerced', () => {
  it('fills list defaults and keeps the root a NAME, never a path', () => {
    const parsed = parseFilesRequest('list', { root: 'workspace', path: '' });
    expect(parsed).toEqual({
      ok: true,
      request: {
        op: 'list', root: 'workspace', path: '', offset: 0, limit: FILES_LIST_DEFAULT_LIMIT,
        sort: 'name', direction: 'asc', showHidden: false, filter: '',
      },
    });
  });

  it('refuses an unknown key, a missing key, a root that is not one of the two, and a bad page', () => {
    const bad: Array<[string, unknown]> = [
      ['unknown key', { root: 'workspace', path: '', extra: 1 }],
      ['missing path', { root: 'workspace' }],
      ['root', { root: '/workspace', path: '' }],
      ['root path', { root: '/etc', path: '' }],
      ['limit 0', { root: 'workspace', path: '', limit: 0 }],
      ['limit 501', { root: 'workspace', path: '', limit: 501 }],
      ['offset -1', { root: 'workspace', path: '', offset: -1 }],
      ['sort', { root: 'workspace', path: '', sort: 'ctime' }],
      ['direction', { root: 'workspace', path: '', direction: 'up' }],
      ['showHidden', { root: 'workspace', path: '', showHidden: 'yes' }],
      ['filter', { root: 'workspace', path: '', filter: 'x'.repeat(257) }],
      ['traversal', { root: 'workspace', path: '../home' }],
    ];
    for (const [name, body] of bad) {
      expect({ name, value: parseFilesRequest('list', body) }).toEqual({ name, value: { ok: false, error: 'files_invalid_request' } });
    }
  });

  it('bounds get: one chunk, inside the file cap, never zero bytes', () => {
    const ok = { root: 'workspace', path: 'a.txt', offset: 0, length: FILES_CHUNK_BYTES };
    expect(parseFilesRequest('get', ok).ok).toBe(true);
    for (const length of [0, FILES_CHUNK_BYTES + 1]) {
      expect(parseFilesRequest('get', { ...ok, length })).toEqual({ ok: false, error: 'files_invalid_request' });
    }
    expect(parseFilesRequest('get', { ...ok, offset: FILES_MAX_FILE_BYTES - FILES_CHUNK_BYTES + 1 }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
    // A path the grammar refuses never reaches the helper.
    expect(parseFilesRequest('get', { ...ok, path: '/etc/passwd' })).toEqual({ ok: false, error: 'files_invalid_request' });
    expect(parseFilesRequest('get', { ...ok, path: '' })).toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('accepts a zero-byte CREATE (an empty file) and refuses a zero-byte append', () => {
    const empty = { root: 'workspace', path: 'empty.txt', mode: 'create', content: '', sha256: 'a'.repeat(64) };
    expect(parseFilesRequest('put', empty)).toMatchObject({ ok: true, request: { op: 'put', mode: 'create', content: '' } });
    expect(parseFilesRequest('put', { ...empty, mode: 'append' })).toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('bounds put: base64 that decodes to the bytes it claims, at most one chunk, with a real SHA-256', () => {
    const body = { root: 'workspace', path: 'a.txt', mode: 'create', content: CHUNK, sha256: SHA };
    expect(parseFilesRequest('put', body).ok).toBe(true);
    for (const [name, patch] of [
      ['short mode', { mode: 'truncate' }],
      ['empty append', { content: '', mode: 'append' }],
      ['not base64', { content: '!!!!' }],
      ['padding lie', { content: 'AAAA====' }],
      ['content too long', { content: b64('x'.repeat(FILES_CHUNK_BYTES + 1)) }],
      ['sha not hex', { sha256: 'not-a-digest' }],
      ['sha short', { sha256: SHA.slice(0, 63) }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect({ name, value: parseFilesRequest('put', { ...body, ...patch }) })
        .toEqual({ name, value: { ok: false, error: 'files_invalid_request' } });
    }
  });

  it('refuses a path that is a root for mkdir/delete/move, so no operation can act on a root itself', () => {
    expect(parseFilesRequest('mkdir', { root: 'workspace', path: '' })).toEqual({ ok: false, error: 'files_invalid_request' });
    expect(parseFilesRequest('delete', { root: 'workspace', path: '' })).toEqual({ ok: false, error: 'files_invalid_request' });
    expect(parseFilesRequest('move', { root: 'workspace', from: '', to: 'x' })).toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('defaults move\'s destination root to the source root, and refuses any other value', () => {
    expect(parseFilesRequest('move', { root: 'workspace', from: 'a', to: 'b' })).toEqual({
      ok: true, request: { op: 'move', root: 'workspace', from: 'a', to: 'b', toRoot: 'workspace' },
    });
    expect(parseFilesRequest('move', { root: 'workspace', from: 'a', to: 'b', toRoot: 'home' }).ok).toBe(true);
    expect(parseFilesRequest('move', { root: 'workspace', from: 'a', to: 'b', toRoot: '/tmp' }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
  });

  it('refuses an operation it does not implement, a non-object body, and a stat flag that is not a boolean', () => {
    expect(parseFilesRequest('chmod', { root: 'workspace', path: 'a' })).toEqual({ ok: false, error: 'files_invalid_request' });
    expect(parseFilesRequest('list', null)).toEqual({ ok: false, error: 'files_invalid_request' });
    expect(parseFilesRequest('list', [])).toEqual({ ok: false, error: 'files_invalid_request' });
    expect(parseFilesRequest('stat', { root: 'workspace', path: 'a', sha256: 'yes' }))
      .toEqual({ ok: false, error: 'files_invalid_request' });
  });
});

describe('filesCommand — the caller\'s strings are data, never shell syntax', () => {
  const request = (patch: Partial<FilesRequest> = {}): FilesRequest =>
    ({ op: 'stat', root: 'workspace', path: 'a.txt', sha256: false, ...patch } as FilesRequest);

  it('sends the fixed script, the op and base64 payloads; the roots ride in the environment', () => {
    const plan = filesCommand(request(), ROOTS);
    expect(plan.command.startsWith("python3 -I -c '")).toBe(true);
    expect(plan.command).toContain("'stat'");
    expect(plan.env).toEqual({ EZIL_FILES_ROOT_WORKSPACE: '/workspace', EZIL_FILES_ROOT_HOME: '/root', EZIL_FILES_REQUIRE_HYDRATED: '0' });
  });

  it('🔴 never lets a path with shell metacharacters become shell syntax', () => {
    const attack = "a'; touch /tmp/files-pwned; echo '";
    const plan = filesCommand(request({ path: attack } as Partial<FilesRequest>), ROOTS);
    expect(plan.command).not.toContain('files-pwned');
    expect(plan.command).not.toContain('touch');
    // …and the path is still IN the payload, base64-encoded, so the helper
    // receives exactly the name the caller meant.
    expect(payloads(plan.command)).toContainEqual(expect.objectContaining({ path: attack }));
  });

  it('base64-encodes a payload with non-ASCII file names (a byte string, not Latin-1)', () => {
    const plan = filesCommand(request({ path: 'фото.png' } as Partial<FilesRequest>), ROOTS);
    expect(payloads(plan.command)).toContainEqual(expect.objectContaining({ path: 'фото.png' }));
    // The raw name never sits in the command line: only its UTF-8 bytes, encoded.
    expect(plan.command).not.toContain('фото');
  });

  it('a full put chunk fits Linux\'s 128 KiB single-argument limit and the signed body cap', () => {
    const content = btoa('x'.repeat(FILES_CHUNK_BYTES));
    const plan = filesCommand({ op: 'put', root: 'workspace', path: 'a.bin', mode: 'create', content, sha256: SHA }, ROOTS);
    // The content rides one argv token, alone.
    expect(plan.command.endsWith(` '${content}'`)).toBe(true);
    expect(content.length).toBeLessThan(128 * 1024);
    // The request body the OS server signs carries the same base64 plus its keys.
    expect(content.length + 512).toBeLessThan(FILES_MAX_BODY_BYTES);
  });

  it('gives a mutation longer than a read, because a recursive delete or a cross-root move can take longer', () => {
    expect(filesCommand(request(), ROOTS).timeout).toBe(20_000);
    expect(filesCommand({ op: 'delete', root: 'workspace', path: 'a' }, ROOTS).timeout).toBe(60_000);
    expect(filesCommand({ op: 'move', root: 'workspace', from: 'a', to: 'b', toRoot: 'home' }, ROOTS).timeout).toBe(60_000);
  });
});

describe('parseFilesAnswer — the container\'s stdout is untrusted', () => {
  it('accepts the helper\'s real list shape and marks only an escaping symlink', () => {
    const line = 'ezil-files:' + JSON.stringify({
      ok: true, path: '', offset: 0, total: 2, scanTruncated: false,
      entries: [{ name: 'a.txt', kind: 'file', size: 3, mtime: 1 }, { name: 'etc', kind: 'symlink', size: 0, mtime: 2, outside: true }],
      roots: { workspace: '/workspace', home: '/root' },
    });
    expect(parseFilesAnswer('list', line)).toEqual({
      ok: true, op: 'list', path: '', offset: 0, total: 2, scanTruncated: false,
      entries: [{ name: 'a.txt', kind: 'file', size: 3, mtime: 1 }, { name: 'etc', kind: 'symlink', size: 0, mtime: 2, outside: true }],
      roots: { workspace: '/workspace', home: '/root' },
    });
  });

  it('refuses an entry name with a separator, a negative size, an unknown kind and a missing field', () => {
    const wrap = (entry: unknown) => 'ezil-files:' + JSON.stringify({ ok: true, path: '', offset: 0, total: 1, scanTruncated: false, entries: [entry] });
    for (const entry of [
      { name: 'a/b', kind: 'file', size: 1, mtime: 1 },
      { name: 'a', kind: 'file', size: -1, mtime: 1 },
      { name: 'a', kind: 'device', size: 1, mtime: 1 },
      { name: 'a', kind: 'file', size: 1 },
      { name: '..', kind: 'dir', size: 0, mtime: 1 },
    ]) {
      expect({ entry, value: parseFilesAnswer('list', wrap(entry)) }).toEqual({ entry, value: { ok: false, error: 'files_failed' } });
    }
  });

  it('refuses an error code it does not know, so the container can never invent one', () => {
    expect(parseFilesAnswer('stat', 'ezil-files:{"ok":false,"error":"files_whatever"}')).toEqual({ ok: false, error: 'files_failed' });
    expect(parseFilesAnswer('stat', 'ezil-files:{"ok":false,"error":"files_outside_root"}')).toEqual({ ok: false, error: 'files_outside_root' });
  });

  it('answers files_failed — never a partial object — for a missing, malformed or truncated line', () => {
    for (const stdout of ['', 'no prefix here', 'ezil-files:{', 'ezil-files:[]', 'ezil-files:null', 'ezil-files:{"ok":true}']) {
      expect({ stdout, value: parseFilesAnswer('get', stdout) }).toEqual({ stdout, value: { ok: false, error: 'files_failed' } });
    }
  });

  it('checks a get body decodes to exactly the length it claims', () => {
    const good = 'ezil-files:' + JSON.stringify({
      ok: true, path: 'a', size: 3, mtime: 1, mtimeNs: '1000000007', offset: 0, length: 3, sha256: SHA, content: btoa('abc'),
    });
    expect(parseFilesAnswer('get', good)).toMatchObject({ ok: true, op: 'get', length: 3, mtimeNs: '1000000007', content: btoa('abc') });
    const lying = 'ezil-files:' + JSON.stringify({
      ok: true, path: 'a', size: 3, mtime: 1, mtimeNs: '1000000007', offset: 0, length: 9, sha256: SHA, content: btoa('abc'),
    });
    expect(parseFilesAnswer('get', lying)).toEqual({ ok: false, error: 'files_failed' });
  });

  // Same-second rewrites are invisible to a whole-second mtime, so the version
  // stamp a caller compares across chunks has to be the nanosecond one.
  it('requires the nanosecond version on get, and never invents one', () => {
    const body = { ok: true, path: 'a', size: 3, mtime: 1, offset: 0, length: 3, sha256: SHA, content: btoa('abc') };
    const missing = 'ezil-files:' + JSON.stringify(body);
    expect(parseFilesAnswer('get', missing)).toEqual({ ok: false, error: 'files_failed' });
    // A JSON number would be rounded past 2^53, so only exact digits pass.
    for (const mtimeNs of [undefined, null, -1, 1.5, 1_000_000_007, '1.5e9', ' 17', 'abc', true, {}]) {
      const bad = 'ezil-files:' + JSON.stringify({ ...body, mtimeNs });
      expect({ mtimeNs, value: parseFilesAnswer('get', bad) }).toEqual({ mtimeNs, value: { ok: false, error: 'files_failed' } });
    }
    const zero = 'ezil-files:' + JSON.stringify({ ...body, mtimeNs: '0' });
    expect(parseFilesAnswer('get', zero)).toMatchObject({ ok: true, mtimeNs: '0' });
    const biggest = 'ezil-files:' + JSON.stringify({ ...body, mtimeNs: '1700000000123456789' });
    expect(parseFilesAnswer('get', biggest)).toMatchObject({ ok: true, mtimeNs: '1700000000123456789' });
  });

  it('accepts a zero-length get ONLY at the end of the file — the empty-file read', () => {
    const empty = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', size: 0, mtime: 1, mtimeNs: '2', offset: 0, length: 0, sha256: SHA, content: '' });
    expect(parseFilesAnswer('get', empty)).toEqual({ ok: true, op: 'get', path: 'a', size: 0, mtime: 1, mtimeNs: '2', offset: 0, length: 0, sha256: SHA, content: '' });
    // Before EOF a zero length would mean bytes went missing, not that the file ended.
    const dropped = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', size: 3, mtime: 1, mtimeNs: '2', offset: 1, length: 0, sha256: SHA, content: '' });
    expect(parseFilesAnswer('get', dropped)).toEqual({ ok: false, error: 'files_failed' });
    // Zero length with content is a contradiction, whatever the offset says.
    const padded = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', size: 0, mtime: 1, mtimeNs: '2', offset: 0, length: 0, sha256: SHA, content: btoa('x') });
    expect(parseFilesAnswer('get', padded)).toEqual({ ok: false, error: 'files_failed' });
  });

  it('keeps a modified-time and a sha256 on stat, and never invents one', () => {
    const withDigest = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', kind: 'file', size: 3, mtime: 7, mode: 420, symlink: false, sha256: SHA });
    expect(parseFilesAnswer('stat', withDigest)).toEqual({ ok: true, op: 'stat', path: 'a', kind: 'file', size: 3, mtime: 7, mode: 420, symlink: false, sha256: SHA });
    const without = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', kind: 'dir', size: 0, mtime: 7, mode: 493, symlink: false });
    expect(parseFilesAnswer('stat', without)).toEqual({ ok: true, op: 'stat', path: 'a', kind: 'dir', size: 0, mtime: 7, mode: 493, symlink: false });
    // A link is `kind: symlink` with size 0, exactly as the listing reports it.
    const link = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', kind: 'symlink', size: 0, mtime: 7, mode: 511, symlink: true });
    expect(parseFilesAnswer('stat', link)).toEqual({ ok: true, op: 'stat', path: 'a', kind: 'symlink', size: 0, mtime: 7, mode: 511, symlink: true });
    // …and a kind the helper may not invent is refused, not passed on.
    const device = 'ezil-files:' + JSON.stringify({ ok: true, path: 'a', kind: 'device', size: 0, mtime: 7, mode: 0, symlink: false });
    expect(parseFilesAnswer('stat', device)).toEqual({ ok: false, error: 'files_failed' });
  });
});

describe('filesStatus — the caller\'s mistake is a 4xx, the computer\'s failure a 502', () => {
  it('maps every code it can answer with, and never answers 413 for anything but too_large', () => {
    const expected: Record<string, number> = {
      files_invalid_request: 400,
      files_outside_root: 403,
      files_permission_denied: 403,
      files_not_found: 404,
      files_too_large: 413,
      files_changed: 409,
      files_checksum_mismatch: 409,
      files_exists: 409,
      files_is_a_directory: 409,
      files_not_a_directory: 409,
      files_not_a_file: 409,
      files_parent_missing: 409,
      files_root_unavailable: 409,
      files_runtime_not_running: 409,
      files_unsupported_provider: 409,
      files_workspace_not_ready: 409,
      files_timeout: 504,
      files_no_space: 507,
      files_failed: 502,
    };
    expect(Object.keys(expected).sort()).toEqual([...FILES_ERRORS].sort());
    for (const [error, status] of Object.entries(expected)) expect({ error, status: filesStatus(error as never) }).toEqual({ error, status });
  });

  it('lists exactly the caps the route enforces', () => {
    // One chunk's body has to fit, with room for the JSON keys around it.
    expect(FILES_MAX_BODY_BYTES).toBeGreaterThan(Math.ceil(FILES_CHUNK_BYTES / 3) * 4 + 512);
    // A file is 8 MiB and a chunk is under 64 KiB: chunked in both directions, so a cap is reachable.
    expect(FILES_MAX_FILE_BYTES / FILES_CHUNK_BYTES).toBeGreaterThan(100);
    expect(FILES_MAX_FILE_BYTES % FILES_CHUNK_BYTES).toBe(0);
  });
});

describe('runFiles / filesWhenRunning — a stopped computer is never woken by a read', () => {
  const listing: FilesRequest = { op: 'list', root: 'workspace', path: '', offset: 0, limit: 200, sort: 'name', direction: 'asc', showHidden: false, filter: '' };

  it('never runs a command when the computer is stopped, and answers runtime_not_running', async () => {
    let execs = 0;
    const exec: FilesExec = async () => { execs += 1; return { exitCode: 0, stdout: '' }; };
    const answer = await filesWhenRunning({ running: async () => false, touch: () => {}, exec }, listing, ROOTS);
    expect(answer).toEqual({ ok: false, error: 'files_runtime_not_running' });
    expect(execs).toBe(0);
  });

  it('touches the computer ONLY after it has answered running, then runs exactly one command', async () => {
    const events: string[] = [];
    const exec: FilesExec = async () => {
      events.push('exec');
      return { exitCode: 0, stdout: 'ezil-files:{"ok":true,"path":"","entries":[],"total":0,"offset":0,"scanTruncated":false}' };
    };
    const answer = await filesWhenRunning({ running: async () => { events.push('running'); return true; }, touch: () => events.push('touch'), exec }, listing, ROOTS);
    expect(events).toEqual(['running', 'touch', 'exec']);
    expect(answer).toMatchObject({ ok: true, op: 'list', total: 0 });
  });

  it('a non-zero exit, a throw, or an absent result line is files_failed — never an empty success', async () => {
    for (const exec of [
      (async () => ({ exitCode: 1, stdout: 'ezil-files:{"ok":true,"path":"","entries":[],"total":0,"offset":0,"scanTruncated":false}' })) as FilesExec,
      (async () => { throw new Error('container went away'); }) as FilesExec,
      (async () => ({ exitCode: 0, stdout: '' })) as FilesExec,
    ]) {
      expect(await runFiles(exec, listing, ROOTS)).toEqual({ ok: false, error: 'files_failed' });
    }
  });

  it('a timed-out exec is files_timeout (504), never a plain failure — its result is unknown', async () => {
    // `timeout` exits 124 (SIGTERM) or 137 (SIGKILL): the helper never answered,
    // so a timed-out `put` may or may not have written, and the app says so.
    for (const exitCode of [124, 137]) {
      const exec: FilesExec = async () => ({ exitCode, stdout: 'ezil-files:{"ok":true,"path":"","entries":[],"total":0,"offset":0,"scanTruncated":false}' });
      expect({ exitCode, answer: await runFiles(exec, listing, ROOTS) })
        .toEqual({ exitCode, answer: { ok: false, error: 'files_timeout' } });
    }
    const aborted = Object.assign(new Error('exec session timed out'), { name: 'TimeoutError' });
    expect(await runFiles((async () => { throw aborted; }) as FilesExec, listing, ROOTS))
      .toEqual({ ok: false, error: 'files_timeout' });
    // Anything else is still files_failed: only a timeout is distinguishable.
    const gone = Object.assign(new Error('container went away'), { name: 'Error' });
    expect(await runFiles((async () => { throw gone; }) as FilesExec, listing, ROOTS))
      .toEqual({ ok: false, error: 'files_failed' });
  });

  it('never returns stderr, which can name a path the caller was not allowed to see', async () => {
    const exec: FilesExec = async () => ({ exitCode: 0, stdout: 'ezil-files:{"ok":false,"error":"files_outside_root"}', stderr: '/etc/shadow denied' });
    const answer = await runFiles(exec, { op: 'stat', root: 'workspace', path: 'a', sha256: false }, ROOTS);
    expect(answer).toEqual({ ok: false, error: 'files_outside_root' });
    expect(JSON.stringify(answer)).not.toContain('/etc/shadow');
  });

  it('refuses a root that is not absolute before it runs anything', async () => {
    let execs = 0;
    const exec: FilesExec = async () => { execs += 1; return { exitCode: 0, stdout: '' }; };
    expect(await runFiles(exec, listing, { workspace: 'workspace', home: '/root' })).toEqual({ ok: false, error: 'files_root_unavailable' });
    expect(execs).toBe(0);
  });
});

describe('the route\'s codes are answerable by the shared error boundary', () => {
  it('every files code is in PUBLIC_ERROR_CODES, or json() would answer internal_error', () => {
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const list = /const PUBLIC_ERROR_CODES = \[([\s\S]*?)\] as const;/.exec(source)![1]!;
    for (const code of FILES_ERRORS) expect({ code, listed: list.includes(`'${code}'`) }).toEqual({ code, listed: true });
  });
});
