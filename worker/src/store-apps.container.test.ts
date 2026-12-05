import { describe, it, expect, mock } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildPreviewStatus } from './preview-bridge';
import { parseAppManifest } from '../../sdk/src/app-manifest';

mock.module('cloudflare:workers', () => ({
  DurableObject: class {}, WorkerEntrypoint: class {}, RpcTarget: class {}, RpcStub: class {}, env: {},
}));
const docker = (...args: string[]) => promisify(execFile)('docker', args, { maxBuffer: 5 * 1024 * 1024 });
const image = process.env.EZIL_STORE_TEST_IMAGE ?? process.env.EZIL_VALIDATE_IMAGE ?? 'ezil-integrated:local';
const available = await docker('image', 'inspect', image).then(() => true, () => false);

describe.skipIf(!available)('store payloads on a network-isolated Linux desktop', () => {
  it('restores AppImage, a 513 MiB tarball, and a deb across replacement and image rollout, then uninstalls them', async () => {
    const { Sandbox } = await import('./index');
    const fixture = fileURLToPath(new URL('./fixtures/store-apps.py', import.meta.url));
    const host = await mkdtemp(join(tmpdir(), 'ezil-store-fixture-'));
    const name = 'ezil-store-fixture-' + crypto.randomUUID();
    const changed = name + ':rollout';
    const exec = (...args: string[]) => docker('exec', name, ...args);
    const refs = new Map<string, unknown>([['ezil:workspaceHydrated', true], ['ezil:workspaceFlushContext', { prefix: '/comp1/branches/main' }]]);
    const storage = {
      list: async ({ prefix }: { prefix: string }) => new Map([...refs].filter(([k]) => k.startsWith(prefix))),
      get: async (k: string | string[]) => Array.isArray(k) ? new Map(k.map(key => [key, refs.get(key)])) : refs.get(k),
      put: async (key: string | Record<string, unknown>, value: unknown) => {
        if (typeof key === 'string') refs.set(key, value);
        else for (const pair of Object.entries(key)) refs.set(...pair);
      },
      delete: async (k: string) => refs.delete(k),
      transaction: async (fn: (s: unknown) => Promise<void>) => fn(storage),
    };
    const computer = Object.assign(Object.create(Sandbox.prototype), {
      ctx: { storage, container: { running: true } },
      env: { SANDBOX_WORKSPACE_R2_BUCKET: { head: async () => ({}) }, SANDBOX_HMAC_SECRET: 'fixture-only' },
      renewActivityTimeout: () => {}, migrationStartBlocked: () => false,
      createSession: async () => ({ id: 'test-session', exec: async (cmd: string, options: { env: { EZIL_APP_INPUT: string } }) => {
        try {
          const out = await docker('exec', '-e', 'SSL_CERT_FILE=/tmp/app-fixtures/tls.crt', '-e',
            'EZIL_APP_INPUT=' + options.env.EZIL_APP_INPUT, name, 'sh', '-c', cmd);
          return { exitCode: 0, stdout: out.stdout };
        } catch (e: any) { return { exitCode: e.code, stdout: e.stdout }; }
      } }),
      deleteSession: async () => {},
    });
    const claims = { userId: 'user1', computerId: 'comp1', sandboxId: 'guac-user1-comp1',
      ts: Date.now(), provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0 };
    const action = (op: unknown) => computer.storeApp(op, claims, 'https://localhost:18443');
    const start = async (base: string) => {
      await docker('run', '--network', 'none', '-d', '--name', name, '--entrypoint', 'sleep', base, 'infinity');
      await docker('cp', fixture, name + ':/tmp/store-fixtures.py');
    };
    const serve = async () => {
      await docker('exec', '-d', name, 'python3', '/tmp/store-fixtures.py', 'serve');
      await exec('sh', '-c', 'for i in $(seq 1 50); do test -f /tmp/fixture-ready && exit 0; sleep .1; done; exit 1');
    };
    try {
      await start(image);
      // A new image derived from the pristine desktop, before the apps exist.
      await docker('commit', '--change', 'LABEL fixture.rollout=2', name, changed);
      const manifests = (JSON.parse((await exec('python3', '/tmp/store-fixtures.py', 'build')).stdout) as unknown[]).map(parseAppManifest);
      await exec('openssl', 'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost', '-keyout', '/tmp/app-fixtures/tls.key', '-out', '/tmp/app-fixtures/tls.crt');
      await docker('cp', name + ':/tmp/app-fixtures', host);
      await serve();
      const corrupt = { ...manifests[0]!, id: 'corrupt', artifacts: { x86_64: { ...manifests[0]!.artifacts.x86_64, sha256: 'f'.repeat(64) } } };
      await expect(action({ verb: 'install', manifest: corrupt })).rejects.toThrow('apps_checksum_mismatch');
      await exec('test', '!', '-e', '/opt/ezil-apps/corrupt/1.0.0');
      const deb = manifests.find(m => m.kind === 'deb')!;
      const foreignSha = (await exec('cat', '/tmp/app-fixtures/foreign.digest')).stdout.trim();
      const foreign = { ...deb, id: 'foreign', artifacts: { x86_64: { ...deb.artifacts.x86_64, sha256: foreignSha } } };
      await expect(action({ verb: 'install', manifest: foreign })).rejects.toThrow('apps_invalid_artifact');
      expect((await action({ verb: 'status' })).apps).toEqual([]);
      for (const manifest of manifests) expect(await action({ verb: 'install', manifest })).toEqual({ ok: true });
      for (const base of [null, image, changed]) {
        if (base) {
          await docker('rm', '-f', name);
          await start(base);
          await exec('test', '!', '-e', '/opt/ezil-apps/fixture-tarball/1.0.0/large');
          await docker('cp', join(host, 'app-fixtures'), name + ':/tmp/');
          await serve();
          await computer.restoreStoreApps('/comp1/branches/main');
        }
        const status = await action({ verb: 'status' });
        expect(status.apps).toHaveLength(3);
        // Simulate an occupied workspace without ever stopping its server.
        await exec('sh', '-c', 'python3 -m http.server 3002 --bind 127.0.0.1 </dev/null >/dev/null 2>&1 & echo $! >/tmp/test-app.pid');
        await exec('bash', '-c', 'for i in $(seq 1 50); do (echo >/dev/tcp/127.0.0.1/3002) 2>/dev/null && exit 0; sleep .1; done; exit 1');
        await expect(action({ verb: 'open', appId: 'fixture-deb' })).rejects.toThrow('apps_preview_port_in_use');
        await exec('sh', '-c', 'kill "$(cat /tmp/test-app.pid)"');
        await exec('mkdir', '-p', '/tmp/empty-workspace');
        await exec('/usr/local/bin/start-devserver.sh', '/tmp/empty-workspace');
        await exec('bash', '-c', 'for i in $(seq 1 50); do (echo >/dev/tcp/127.0.0.1/3002) 2>/dev/null && exit 0; sleep .1; done; exit 1');
        const uid = (await exec('id', '-u', 'ezil-app')).stdout.trim();
        for (const m of manifests) {
          await exec('test', '-x', '/opt/ezil-apps/' + m.id + '/1.0.0/' + m.entry);
          expect(await action({ verb: 'open', appId: m.id })).toEqual({ ok: true });
          expect((await exec('cat', '/home/ezil-apps/' + m.id + '/launched')).stdout.trim()).toEqual(uid);
          expect((await exec('cat', '/usr/local/share/applications/ezil-store-' + m.id + '.desktop')).stdout)
            .toContain('Exec=/usr/local/bin/ezil-app-install launch ' + m.id);
        }
        const mode = (await exec('cat', '/tmp/devserver.mode')).stdout.trim();
        const http = await exec('python3', '-c', 'import urllib.request; print(urllib.request.urlopen("http://localhost:3002/").status)');
        expect(buildPreviewStatus(http.stdout.trim() === '200', false, 'running', true, mode).is_real_app).toBe(true);
        await exec('test', '!', '-e', '/tmp/should-not-run');
        expect(Number((await exec('stat', '-c', '%s', '/opt/ezil-apps/fixture-tarball/1.0.0/large')).stdout)).toBe(513 * 1024 ** 2);
      }
      for (const manifest of manifests) {
        expect(await action({ verb: 'uninstall', appId: manifest.id })).toEqual({ ok: true });
        await exec('test', '!', '-e', '/opt/ezil-apps/' + manifest.id);
        await exec('test', '!', '-e', '/usr/local/share/applications/ezil-store-' + manifest.id + '.desktop');
      }
      expect((await action({ verb: 'status' })).apps).toEqual([]);
    } finally {
      await docker('rm', '-f', name).catch(() => {});
      await docker('rmi', changed).catch(() => {});
      await rm(host, { recursive: true, force: true });
    }
  }, 600_000);
});
