import { describe, expect, it, mock } from 'bun:test';
import { mintPreviewTokenV2 } from './hmac';
import { parseAppOperation } from './store-apps';
import catalog from '../../sdk/src/catalog.json';

mock.module('cloudflare:workers', () => ({
  DurableObject: class {}, WorkerEntrypoint: class {}, RpcTarget: class {}, RpcStub: class {}, env: {},
}));

const computer = 'guac-user1-comp1';
const env = { SANDBOX_HMAC_SECRET: 'test-app-secret', Sandbox: { idFromName: (name: string) => name,
  get: () => ({ storeApp: async () => ({ ok: true, apps: [], tooLarge: false }) }) } };
async function request(action: string, body?: unknown, claims = {}) {
  const worker = (await import('./index')).default;
  const method = body === undefined ? 'GET' : 'POST';
  const path = '/sandbox/' + computer + '/apps/' + action;
  const serialized = body === undefined ? '' : JSON.stringify(body);
  const token = await mintPreviewTokenV2(env.SANDBOX_HMAC_SECRET, {
    ts: Date.now(), sandboxId: computer, computerId: 'comp-1', userId: 'user-1', provider: 'cloudflare',
    store: '', generation: 0, leaseEpoch: 0, ...claims,
  }, { method, path, body: serialized });
  return worker.fetch(new Request('https://api-desktop.ezil.org' + path, {
    method, headers: { 'x-ezil-auth': token }, body: method === 'POST' ? serialized : undefined,
  }), env as never);
}

describe('signed App Store routes', () => {
  const app = catalog[0]!;
  for (const [action, body] of Object.entries({
    install: { manifest: app }, open: { appId: app.id }, uninstall: { appId: app.id }, status: {},
    ['payload/' + app.artifacts.x86_64.sha256]: undefined,
  })) {
    it(action + ' binds the full signer identity and the sandbox path', async () => {
      for (const claims of [{ userId: 'another-user' }, { computerId: 'another-computer' }, { sandboxId: 'another-sandbox' }]) {
        expect((await request(action, body, claims)).status).toBe(401);
      }
    });
  }
  it('returns the named AWS refusal and accepts a correctly bound Cloudflare operation', async () => {
    const aws = await request('install', { manifest: app }, { provider: 'aws-ec2' });
    expect(await aws.json()).toEqual({ ok: false, error: 'apps_unsupported_provider' });
    expect((await request('status', {})).status).toBe(200);
  });
  it('accepts the catalog manifest and refuses unrecognized fields, commands and unpinned artifacts', async () => {
    expect(parseAppOperation('install', { manifest: app })?.verb).toBe('install');
    expect(parseAppOperation('install', { manifest: { ...app, command: 'ignored' } })).toBeNull();
    expect(parseAppOperation('install', { manifest: { ...app, artifacts: {} } })).toBeNull();
    expect(parseAppOperation('status', { appId: app.id })).toBeNull();
    expect(parseAppOperation('uninstall', { appId: 'app-store' })).toBeNull();
    expect((await request('install', { manifest: 'x'.repeat(32769) })).status).toBe(413);
    expect((await request('open', { appId: app.id, command: 'ignored' })).status).toBe(400);
  });
});

it('commits verified multipart payloads once in workerd and R2', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  await promisify(execFile)('node', [fileURLToPath(new URL('../scripts/check-store-cache.mjs', import.meta.url))], { timeout: 45_000 });
}, 50_000);

it('guards runtime operations behind the admitted workspace and migration fence, and status never starts a computer', async () => {
  const { Sandbox } = await import('./index');
  const data = new Map<string, unknown>([
    ['ezil:workspaceFlushContext', { prefix: '/computer1/branches/main' }],
    ['ezil:workspaceHydrated', true],
    ['ezil:systemTooLarge', true],
  ]);
  const fake = Object.assign(Object.create(Sandbox.prototype), {
    ctx: { storage: { get: async (k: string) => data.get(k) }, container: { running: false } },
    migrationStartBlocked: async () => true,
    createSession: () => { throw new Error('must never touch the computer'); },
  });
  const request = (verb: string, computerId = 'computer1') => fake.storeApp({ verb, appId: 'fixture' },
    { userId: 'user', computerId }, 'https://api-desktop.ezil.org');
  expect(await request('status')).toEqual({ ok: true, apps: [], tooLarge: true });
  for (const verb of ['open', 'uninstall', 'status', 'install']) {
    expect((await request(verb, 'computer2')).error).toBe('hmac_v2_identity_mismatch');
    if (verb !== 'status') expect((await request(verb)).error).toBe('runtime_not_running');
  }
  fake.ctx.container.running = true;
  expect((await request('open')).error).toBe('migrating');
  data.set('ezil:workspaceHydrated', false);
  expect((await request('open')).error).toBe('apps_workspace_not_ready');
});
