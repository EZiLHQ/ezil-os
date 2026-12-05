/**
 * `POST /sandbox/:name/files/:op` through the Worker's REAL `fetch()` route
 * table (the same `mock.module` technique as `repo-open-route.test.ts`). Only
 * the Durable Object is faked, and it records what reached it, so "never
 * reached the computer" is an assertion rather than a comment.
 *
 * The helper's own behaviour is `files-helper.test.ts`; the real image is
 * `files.container.test.ts`.
 */
import { describe, expect, it, mock } from 'bun:test';

mock.module('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
  RpcStub: class {},
  env: {},
}));

import { mintPreviewTokenV2, type PreviewTokenV2Claims } from './hmac';
import type { FilesAnswer, FilesRequest, FilesRoots } from './files';

const SECRET = 'files-route-secret';
const SANDBOX = 'guac-user1-comp1';
const PATH = `/sandbox/${SANDBOX}/files/list`;
const LIST_BODY = JSON.stringify({ root: 'workspace', path: '', offset: 0, limit: 50 });

const claims = (patch: Partial<PreviewTokenV2Claims> = {}): PreviewTokenV2Claims => ({
  ts: Date.now(), sandboxId: SANDBOX, computerId: 'comp-1', userId: 'user-1',
  provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0, ...patch,
});

const LIST_ANSWER: FilesAnswer = {
  ok: true, op: 'list', path: '', offset: 0, total: 1, scanTruncated: false,
  entries: [{ name: 'hello.txt', kind: 'file', size: 11, mtime: 1 }],
  roots: { workspace: '/workspace', home: '/root' },
};

function fakeNamespace(answer: FilesAnswer | (() => never) = LIST_ANSWER) {
  const calls: Array<{ request: FilesRequest; roots: FilesRoots }> = [];
  const impl: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    files: async (...args) => {
      calls.push({ request: args[0] as FilesRequest, roots: args[1] as FilesRoots });
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  const stub = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return impl[prop] ?? (async () => undefined);
    },
  });
  return { binding: { idFromName: (name: string) => ({ name }), get: () => stub }, calls };
}

async function loadWorker(): Promise<{ fetch(request: Request, env: unknown): Promise<Response> }> {
  return ((await import('./index')) as unknown as { default: { fetch(request: Request, env: unknown): Promise<Response> } }).default;
}

async function signed(opts: { claims?: PreviewTokenV2Claims; signBody?: string; sendBody?: string; path?: string } = {}) {
  const path = opts.path ?? PATH;
  const body = opts.signBody ?? LIST_BODY;
  const token = await mintPreviewTokenV2(SECRET, opts.claims ?? claims(), { method: 'POST', path, body });
  return new Request(`https://api-desktop.ezil.org${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ezil-auth': token }, body: opts.sendBody ?? body,
  });
}

const env = (binding: unknown, extra: Record<string, unknown> = {}) =>
  ({ Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {}, ...extra });

describe('POST /sandbox/:name/files/:op on the real route table', () => {
  it('a valid list reaches THIS computer, with the parsed request and both server-resolved roots', async () => {
    const worker = await loadWorker();
    const { binding, calls } = fakeNamespace();
    const response = await worker.fetch(await signed(), env(binding));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(LIST_ANSWER);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      request: { op: 'list', root: 'workspace', path: '', offset: 0, limit: 50, sort: 'name', direction: 'asc', showHidden: false, filter: '' },
      // The workspace repo-open mounts, and the computer's own home — never a path the caller sent.
      roots: { workspace: '/workspace', home: '/root', requireHydrated: true },
    });
  });

  it('takes the home root from EZIL_FILES_HOME_ROOT, so an image that moves HOME needs no code change', async () => {
    const worker = await loadWorker();
    const { binding, calls } = fakeNamespace();
    const body = JSON.stringify({ root: 'home', path: 'notes', offset: 0, limit: 10 });
    await worker.fetch(await signed({ signBody: body }), env(binding, { EZIL_FILES_HOME_ROOT: '/home/neko' }));
    expect(calls[0]!.roots).toEqual({ workspace: '/workspace', home: '/home/neko', requireHydrated: true });
  });

  it('passes a get answer (a chunk and its digest) back unchanged', async () => {
    const worker = await loadWorker();
    const answer: FilesAnswer = { ok: true, op: 'get', path: 'a.txt', size: 3, mtime: 1, mtimeNs: '1000000001', offset: 0, length: 3, sha256: 'a'.repeat(64), content: btoa('abc') };
    const { binding } = fakeNamespace(answer);
    const body = JSON.stringify({ root: 'workspace', path: 'a.txt', offset: 0, length: 3 });
    const response = await worker.fetch(await signed({ signBody: body, path: `/sandbox/${SANDBOX}/files/get` }), env(binding));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(answer);
  });

  it('refuses an unsigned request before anything reaches the computer', async () => {
    const worker = await loadWorker();
    const { binding, calls } = fakeNamespace();
    const request = new Request(`https://api-desktop.ezil.org${PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: LIST_BODY });
    const response = await worker.fetch(request, env(binding));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: 'hmac_v2_required' });
    expect(calls).toHaveLength(0);
  });

  it('🔴 an AWS computer gets the named refusal files_unsupported_provider and never reaches a container', async () => {
    const worker = await loadWorker();
    const { binding, calls } = fakeNamespace();
    const response = await worker.fetch(await signed({ claims: claims({ provider: 'aws-ec2', store: 's3' }) }), env(binding));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'files_unsupported_provider' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a body the request grammar does not allow, and an op it does not implement', async () => {
    const worker = await loadWorker();
    for (const [path, body] of [
      [PATH, JSON.stringify({ root: 'workspace', path: '../home', offset: 0, limit: 10 })],
      [PATH, JSON.stringify({ root: 'workspace', path: '', offset: 0, limit: 10, extra: true })],
      [PATH, JSON.stringify({ root: '/workspace', path: '', offset: 0, limit: 10 })],
      [`/sandbox/${SANDBOX}/files/chmod`, JSON.stringify({ root: 'workspace', path: 'a' })],
      [`/sandbox/${SANDBOX}/files/put`, JSON.stringify({ root: 'workspace', path: 'a', mode: 'create', content: 'not base64', sha256: 'a'.repeat(64) })],
    ] as Array<[string, string]>) {
      const { binding, calls } = fakeNamespace();
      const response = await worker.fetch(await signed({ signBody: body, path }), env(binding));
      expect({ path, body, status: response.status, answer: await response.json() })
        .toEqual({ path, body, status: 400, answer: { ok: false, error: 'files_invalid_request' } });
      expect(calls).toHaveLength(0);
    }
  });

  it('answers 413 — never a truncated body — for a request above the route\'s own cap', async () => {
    const worker = await loadWorker();
    const { binding, calls } = fakeNamespace();
    const huge = JSON.stringify({ root: 'workspace', path: 'a.bin', mode: 'create', content: 'A'.repeat(200 * 1024), sha256: 'a'.repeat(64) });
    const response = await worker.fetch(await signed({ signBody: huge, path: `/sandbox/${SANDBOX}/files/put` }), env(binding));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ ok: false, error: 'request_too_large' });
    expect(calls).toHaveLength(0);
  });

  it('turns a stopped computer into 409 files_runtime_not_running', async () => {
    const worker = await loadWorker();
    const { binding } = fakeNamespace({ ok: false, error: 'files_runtime_not_running' });
    const response = await worker.fetch(await signed(), env(binding));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'files_runtime_not_running' });
  });

  it('🔴 a misconfigured workspace store is files_root_unavailable, never the unmounted fallback', async () => {
    const worker = await loadWorker();
    const { binding, calls } = fakeNamespace();
    // 's3' with no credentials: `repoOpenRoot` refuses rather than guess a root.
    const response = await worker.fetch(await signed(), env(binding, { EZIL_WORKSPACE_STORE: 's3' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'files_root_unavailable' });
    expect(calls).toHaveLength(0);
  });

  it('maps the helper\'s refusals to their statuses without leaking anything else', async () => {
    const worker = await loadWorker();
    for (const [answer, status] of [
      [{ ok: false, error: 'files_outside_root' }, 403],
      [{ ok: false, error: 'files_not_found' }, 404],
      [{ ok: false, error: 'files_too_large' }, 413],
      [{ ok: false, error: 'files_failed' }, 502],
    ] as Array<[FilesAnswer, number]>) {
      const { binding } = fakeNamespace(answer);
      const response = await worker.fetch(await signed(), env(binding));
      expect({ answer, status: response.status, body: await response.json() }).toEqual({ answer, status, body: answer });
    }
  });

  it('a Durable Object that throws is files_failed, never a 200 with no answer', async () => {
    const worker = await loadWorker();
    const { binding } = fakeNamespace((() => { throw new Error('container went away'); }) as never);
    const response = await worker.fetch(await signed(), env(binding));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: 'files_failed' });
  });
});
