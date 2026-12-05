/**
 * The Files helper against the REAL desktop image: list, put, get, stat, move
 * and delete run through `docker exec` in the image the computers actually boot,
 * with a bind mount standing in for the workspace.
 *
 * What it proves: the image's own python3 runs the helper; every operation
 * works through the same command `filesCommand` builds; and a symlink to `/etc`
 * — both a file link and a directory link — is refused by `realpath`
 * confinement rather than followed.
 *
 * What it does NOT exercise: the Sandbox SDK's `exec`/session transport and the
 * Durable Object's running check (those are `files-route.test.ts`), and the R2
 * mount's own semantics (a plain directory is used, so this suite is about the
 * helper and the image, not the mount).
 *
 * Gated like every `*.container.test.ts` suite: skipped unless the image exists
 * locally. Run:
 *   EZIL_VALIDATE_IMAGE=ezil-desktop:local bun test src/files.container.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FILES_CHUNK_BYTES, filesCommand, parseFilesAnswer, type FilesRequest, type FilesRoots } from './files';

const IMAGE = process.env.EZIL_VALIDATE_IMAGE ?? process.env.EZIL_CHECKPOINT_IMAGE ?? 'ezil-integrated:local';
const RUN_ID = `ezil-files-${randomBytes(4).toString('hex')}`;
const T = 600_000;

const imagePresent = await new Promise<boolean>(resolve => {
  const probe = spawn('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
  probe.on('close', code => resolve(code === 0));
  probe.on('error', () => resolve(false));
});
if (!imagePresent) console.log(`SKIPPING files.container.test.ts: image ${IMAGE} is not present locally (nothing was proved).`);

const docker = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise(resolve => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ code: code ?? 1, stdout: out, stderr: err }));
    child.on('error', error => resolve({ code: 1, stdout: '', stderr: String(error) }));
  });

let hostWorkspace = '';
let hostHome = '';
let container = '';
const roots: FilesRoots = { workspace: '/workspace', home: '/root', requireHydrated: false };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const utf8 = (text: string) => new TextEncoder().encode(text);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Exactly the Worker's command, run in the image — the env rides `docker exec -e`. */
async function run(request: FilesRequest) {
  const plan = filesCommand(request, roots);
  const args = ['exec'];
  for (const [key, value] of Object.entries(plan.env)) args.push('-e', `${key}=${value}`);
  args.push(container, 'bash', '-c', plan.command);
  const result = await docker(args);
  return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr };
}

async function answer(request: FilesRequest) {
  const result = await run(request);
  if (result.exitCode !== 0) throw new Error(`docker exec failed (${result.exitCode}): ${result.stderr}`);
  return parseFilesAnswer(request.op, result.stdout);
}

beforeAll(async () => {
  if (!imagePresent) return;
  hostWorkspace = mkdtempSync(join(tmpdir(), `${RUN_ID}-ws-`));
  hostHome = mkdtempSync(join(tmpdir(), `${RUN_ID}-home-`));
  container = `${RUN_ID}-c`;
  const started = await docker([
    'run', '-d', '--name', container, '--network', 'none',
    '-v', `${hostWorkspace}:/workspace`, '-v', `${hostHome}:/root`,
    '--entrypoint', 'sleep', IMAGE, 'infinity',
  ]);
  if (started.code !== 0) throw new Error(`docker run failed: ${started.stderr}`);
  const version = await docker(['exec', container, 'python3', '--version']);
  if (version.code !== 0) throw new Error(`the image has no python3, which the Files helper requires: ${version.stderr}`);
}, T);

afterAll(async () => {
  if (container) await docker(['rm', '-f', container]);
  for (const dir of [hostWorkspace, hostHome]) if (dir) rmSync(dir, { recursive: true, force: true });
}, T);

describe.skipIf(!imagePresent)('files helper in the real desktop image', () => {
  it('creates a folder and writes a file the image\'s own tools can read', async () => {
    expect(await answer({ op: 'mkdir', root: 'workspace', path: 'docs' })).toEqual({ ok: true, op: 'mkdir', path: 'docs' });
    const bytes = utf8('hello from Files');
    expect(await answer({ op: 'put', root: 'workspace', path: 'docs/hello.txt', mode: 'create', content: b64(bytes), sha256: sha(bytes) }))
      .toMatchObject({ ok: true, size: bytes.length });
    const read = await docker(['exec', container, 'cat', '/workspace/docs/hello.txt']);
    expect(read.stdout).toBe('hello from Files');
  });

  it('lists, stats and reads it back through the route\'s own shapes', async () => {
    const list = await answer({ op: 'list', root: 'workspace', path: 'docs', offset: 0, limit: 50, sort: 'name', direction: 'asc', showHidden: false, filter: '' });
    if (!list.ok) throw new Error(JSON.stringify(list));
    expect(list.entries.map(entry => entry.name)).toEqual(['hello.txt']);
    // Computed, never a byte count written by hand: the written string is the
    // contract, and a hardcoded 15 disagreed with its own 16-byte fixture.
    expect(list.entries[0]).toMatchObject({ kind: 'file', size: utf8('hello from Files').length });

    const stat = await answer({ op: 'stat', root: 'workspace', path: 'docs/hello.txt', sha256: true });
    if (!stat.ok || stat.op !== 'stat') throw new Error(JSON.stringify(stat));
    expect(stat.sha256).toBe(sha(utf8('hello from Files')));

    const get = await answer({ op: 'get', root: 'workspace', path: 'docs/hello.txt', offset: 0, length: 5 });
    expect(get).toMatchObject({ ok: true, length: 5, content: btoa('hello') });
  });

  it('uploads a 1 MiB file in 64 KiB chunks and gets the identical bytes back, chunk by chunk', async () => {
    const bytes = new Uint8Array(1024 * 1024);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31) % 251;
    for (let offset = 0; offset < bytes.length; offset += FILES_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, Math.min(offset + FILES_CHUNK_BYTES, bytes.length));
      const result = await answer({
        op: 'put', root: 'workspace', path: 'docs/blob.bin',
        mode: offset === 0 ? 'create' : 'append', content: b64(chunk), sha256: sha(chunk),
      });
      expect({ offset, ok: result.ok }).toEqual({ offset, ok: true });
    }
    const parts: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.length; offset += FILES_CHUNK_BYTES) {
      const length = Math.min(FILES_CHUNK_BYTES, bytes.length - offset);
      const chunk = await answer({ op: 'get', root: 'workspace', path: 'docs/blob.bin', offset, length });
      if (!chunk.ok || chunk.op !== 'get') throw new Error(JSON.stringify(chunk));
      expect({ offset, sha256: chunk.sha256 }).toEqual({ offset, sha256: sha(bytes.subarray(offset, offset + length)) });
      parts.push(Uint8Array.from(atob(chunk.content), char => char.charCodeAt(0)));
    }
    const readBack = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of parts) { readBack.set(part, at); at += part.length; }
    expect(sha(readBack)).toBe(sha(bytes));
  }, T);

  it('moves a file inside the workspace and into the home root, and deletes a whole folder', async () => {
    expect(await answer({ op: 'move', root: 'workspace', from: 'docs/hello.txt', to: 'moved.txt', toRoot: 'workspace' }))
      .toEqual({ ok: true, op: 'move', from: 'docs/hello.txt', to: 'moved.txt' });
    expect(await answer({ op: 'move', root: 'workspace', from: 'moved.txt', to: 'kept.txt', toRoot: 'home' }))
      .toEqual({ ok: true, op: 'move', from: 'moved.txt', to: 'kept.txt' });
    expect((await docker(['exec', container, 'cat', '/root/kept.txt'])).stdout).toBe('hello from Files');
    expect(await answer({ op: 'delete', root: 'workspace', path: 'docs' })).toEqual({ ok: true, op: 'delete', path: 'docs' });
    expect(await answer({ op: 'stat', root: 'workspace', path: 'docs', sha256: false })).toEqual({ ok: false, error: 'files_not_found' });
  });

  it('🔴 refuses a symlink to /etc/passwd and a symlinked /etc directory, however it is reached', async () => {
    await docker(['exec', container, 'ln', '-s', '/etc/passwd', '/workspace/pass']);
    await docker(['exec', container, 'ln', '-s', '/etc', '/workspace/etc']);
    for (const request of [
      { op: 'stat', root: 'workspace', path: 'pass', sha256: false },
      { op: 'get', root: 'workspace', path: 'pass', offset: 0, length: 10 },
      { op: 'stat', root: 'workspace', path: 'etc/passwd', sha256: false },
      { op: 'list', root: 'workspace', path: 'etc', offset: 0, limit: 10, sort: 'name', direction: 'asc', showHidden: false, filter: '' },
      { op: 'delete', root: 'workspace', path: 'etc/passwd' },
    ] as FilesRequest[]) {
      expect({ request, answer: await answer(request) }).toEqual({ request, answer: { ok: false, error: 'files_outside_root' } });
    }
    // The listing still shows the link — and marks it, so the app can refuse it visibly.
    const list = await answer({ op: 'list', root: 'workspace', path: '', offset: 0, limit: 50, sort: 'name', direction: 'asc', showHidden: false, filter: '' });
    if (!list.ok) throw new Error(JSON.stringify(list));
    expect(list.entries.find(entry => entry.name === 'pass')).toMatchObject({ kind: 'symlink', outside: true });
    // /etc/passwd itself was never touched.
    expect((await docker(['exec', container, 'head', '-1', '/etc/passwd'])).stdout).toContain('root:');
  });

  it('refuses a traversal, an absolute path and a NUL byte the same way', async () => {
    for (const path of ['../root/kept.txt', '/etc/passwd', 'a\u0000b']) {
      expect({ path, answer: await answer({ op: 'stat', root: 'workspace', path, sha256: false }) })
        .toEqual({ path, answer: { ok: false, error: 'files_invalid_request' } });
    }
  });
});
