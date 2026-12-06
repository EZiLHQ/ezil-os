/**
 * The index.ts hook for AWS computers (GATEWAY-CONTRACT-v1), through the REAL route table
 * (`default.fetch`), with a real AwsTunnelRegistry behind a fake namespace and fake
 * Cloudflare/origin fetches. Proves: everything AWS is 404/401 while AWS_ROUTING_ENABLED is
 * unset (today's behaviour, incl. `provider_not_routable`); when enabled, tunnel → preview →
 * bootstrap → gw1-signed origin forward; and Cloudflare bridge hosts still reach their own
 * dispatcher. Shipped with the hook in gw-index-hook.patch.
 */
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';

mock.module('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
  RpcStub: class {},
  env: {},
}));

import vectors from './aws-gateway.vectors.json';
import { decodeControlKey, verifyGatewayHeader, type FetchLike } from './aws-origin';
import { AwsTunnelRegistry, verifyAwsTunnelOrigin, type TunnelStorage } from './aws-tunnels';
import { deriveNekoCredentials, hmacSha256Hex, PREVIEW_TOKEN_PAYLOAD, mintPreviewCookie, mintPreviewTokenV2, type PreviewTokenV2Claims } from './hmac';
import { deriveAiProxyToken } from './ai-proxy';
import { AWS_DESKTOP_CONFIG_APPLY_MS, sha256Hex } from './aws-ice';
import { relayExpiryFor } from './relay-refresh';

const worker = (await import('./index')).default;
const SECRET = 'aws-hook-test-secret';
const USER = 'u0a0a0a0a0a0a0a0a';
const CID = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const SID = 'guac-u0a0a0a0a0a0a0a0-0b0b0b0b0b0b4b0b';
const ORIGIN_ZONE = 'origin.ezil.work';
const KEY = decodeControlKey(vectors.controlKeyBase64)!;

function memStorage(): TunnelStorage {
  const map = new Map<string, unknown>();
  return {
    async get<T>(k: string) { return map.get(k) as T | undefined; },
    async put<T>(k: string, v: T) { map.set(k, structuredClone(v)); },
    async delete(k: string) { return map.delete(k); },
  };
}

/** Cloudflare API fake: tunnel/dns ids, a token, and connections from the instance IP. */
const cfApiFetch = async (url: string): Promise<Response> => {
  const result = url.endsWith('/token') ? 'tunnel-token-0123456789'
    : url.endsWith('/connections') ? [{ conns: [{ origin_ip: '13.200.1.2' }] }]
    : { id: 'tid' };
  return new Response(JSON.stringify({ success: true, result }), { status: 200 });
};

function env(over: Record<string, unknown> = {}, tunnelFetch: FetchLike = cfApiFetch, nowMs: () => number = Date.now) {
  const registries = new Map<string, AwsTunnelRegistry>();
  const base = {
    SANDBOX_HMAC_SECRET: SECRET,
    SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work',
    AWS_ORIGIN_ZONE: ORIGIN_ZONE,
    AWS_ORIGIN_ZONE_ALLOWLIST: ORIGIN_ZONE,
    AWS_TUNNEL_CF_ACCOUNT_ID: 'acct', AWS_TUNNEL_CF_ZONE_ID: 'zone', AWS_TUNNEL_CF_API_TOKEN: 'tok',
  };
  const ns = {
    idFromName: (n: string) => n,
    get: (id: string) => {
      if (!registries.has(id)) registries.set(id, new AwsTunnelRegistry({ storage: memStorage() }, base, tunnelFetch, undefined, nowMs));
      return registries.get(id)!;
    },
  };
  return { ...base, AWS_TUNNELS: ns, Sandbox: {}, ...over } as never;
}

const claims = (over: Partial<PreviewTokenV2Claims> = {}): PreviewTokenV2Claims => ({
  ts: Date.now(), sandboxId: SID, computerId: CID, userId: USER, provider: 'aws-ec2', store: '', generation: 1, leaseEpoch: 2, ...over,
});

async function signed(method: string, path: string, body: string, c = claims()): Promise<Request> {
  const token = await mintPreviewTokenV2(SECRET, c, { method, path, body });
  return new Request(`https://api.ezil.work${path}`, { method, body, headers: { 'x-ezil-auth': token, 'content-type': 'application/json' } });
}

const tunnelBody = JSON.stringify({
  computerId: CID, sandboxId: SID, generation: 1, leaseEpoch: 2, instanceId: 'i-0123456789abcdef0',
  region: 'ap-south-1', publicIp: '13.200.1.2', controlKey: vectors.controlKeyBase64,
});
const previewBody = JSON.stringify({ userId: USER, projectId: CID });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/**
 * A fake AWS host behind the origin (gw1 verified on every call: status, ice push, neko admin
 * API) plus a fake Cloudflare Realtime TURN API. Records what the Worker sent.
 */
interface FakeHost {
  bootId?: string; aiConfigured?: boolean;
  configured: boolean; desktop: string; ice: string; relayExpiresAt: number; screen: { width: number; height: number };
  /** code-server answers its /healthz on 8443; otherwise the edge's 502. */
  codeUp?: boolean;
  /** neko's admin API (8181) not up yet: the edge's 502. */
  nekoDown?: boolean;
  pushed?: { ai?: { baseUrl: string; proxyToken: string }; expiresAt: number; neko: { user: string; admin: string }; backend: Array<{ urls: string[] }> };
  turnCalls: number; turnStatus?: number; bad: string[]; paths: string[];
  /** The host advertises the `open-url` op on its GW-5 status (a newer AMI); absent on an older host. */
  browserOpenUrl?: boolean;
  /** What the host's open-url route answers, and the delivered bodies it saw. */
  openUrlAnswer?: { status: number; body: unknown };
  openUrlBodies?: string[];
}
function installAwsHost(over: Partial<FakeHost> = {}): FakeHost {
  const h: FakeHost = { configured: false, desktop: 'absent', ice: 'none', relayExpiresAt: Date.now() + 1_200_000,
    screen: { width: 1280, height: 720 }, turnCalls: 0, bad: [], paths: [], ...over };
  const runtimeId = 'c'.repeat(32);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
    if (url.hostname === 'rtc.live.cloudflare.com') {
      h.turnCalls++;
      if (headers.get('authorization') !== 'Bearer turn-api-token') h.bad.push('turn auth');
      if (h.turnStatus) return j({}, h.turnStatus);
      return j({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] },
        { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'tu', credential: 'tp' }] }, 201);
    }
    h.paths.push(`${method} ${url.pathname}`);
    if (url.hostname !== `c-${SID}-g1-e2.${ORIGIN_ZONE}`) h.bad.push(`host ${url.hostname}`);
    const v = await verifyGatewayHeader(headers.get('x-ezil-gw'), KEY, { computerId: CID, generation: 1, leaseEpoch: 2 }, method, url.pathname, Math.floor(Date.now() / 1000));
    if (!v.ok) { h.bad.push(`gw ${url.pathname} ${v.error}`); return j({ ok: false }, 401); }
    if (url.pathname.startsWith('/__ezil/control/restart-desktop/')) return j({ ok: true, state: 'restart_requested' });
    if (url.pathname === '/__p/8443/healthz') return h.codeUp ? j({ status: 'alive' }) : j({ ok: false, error: 'desktop_unreachable' }, 502);
    // Like the host: the held config's expiry once one was pushed (agent.py _desktop_status).
    if (url.pathname === '/__ezil/control/desktop') return j({ ok: true, configured: h.configured, expiresAt: h.pushed?.expiresAt ?? null, desktop: h.desktop, ice: h.ice, bootId: h.bootId, aiConfigured: h.aiConfigured,
      ...(h.browserOpenUrl === undefined ? {} : { browserOpenUrl: h.browserOpenUrl }) });
    if (url.pathname.startsWith('/__ezil/control/open-url/')) {
      if (url.pathname.slice('/__ezil/control/open-url/'.length) !== (await sha256Hex(body))) h.bad.push('open-url digest');
      (h.openUrlBodies ??= []).push(body);
      const a = h.openUrlAnswer ?? { status: 200, body: { ok: true } };
      return j(a.body, a.status);
    }
    if (url.pathname.startsWith('/__ezil/control/ice/')) {
      if (url.pathname.slice(20) !== (await sha256Hex(body))) h.bad.push('digest');
      h.pushed = JSON.parse(body);
      return j({ ok: true, state: 'accepted' });
    }
    if (h.nekoDown && url.pathname.startsWith('/__p/8181/')) return j({ ok: false, error: 'desktop_unreachable' }, 502);
    const neko = await deriveNekoCredentials({ SANDBOX_HMAC_SECRET: SECRET }, SID);
    if (url.pathname === '/__p/8181/api/login') return (JSON.parse(body) as { password: string }).password === neko.admin ? j({ token: 't' }) : j({}, 401);
    if (url.pathname === '/__p/8181/api/relay' && method === 'GET') return j({ runtimeId, expiresAt: h.relayExpiresAt });
    if (url.pathname === '/__p/8181/api/relay' && method === 'POST') {
      h.relayExpiresAt = (JSON.parse(body) as { expiresAt: number }).expiresAt;
      return j({ runtimeId, expiresAt: h.relayExpiresAt });
    }
    if (url.pathname === '/__p/8181/api/room/screen') {
      if (headers.get('authorization') !== 'Bearer t') { h.bad.push('screen auth'); return j({}, 401); }
      if (method === 'POST') {
        const b = JSON.parse(body) as { width: number; height: number };
        h.screen = { width: b.width, height: b.height };
        return j({});
      }
      return j(h.screen);
    }
    if (url.pathname === '/__p/8181/api/logout') return j({});
    return j({ ok: false }, 404);
  }) as typeof fetch;
  return h;
}

describe('AWS routing disabled (the default): behaviour unchanged', () => {
  const e = () => env();
  it('the tunnel API answers 404', async () => {
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e())).status).toBe(404);
  });
  it('an AWS browser hostname answers 404 aws_routing_disabled', async () => {
    const res = await worker.fetch(new Request(`https://aws-8181-${SID}-aws.ezil.work/`), e());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'aws_routing_disabled' });
  });
  it('an aws-ec2 v2 preview is still refused provider_not_routable', async () => {
    const res = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'provider_not_routable' });
  });
  it('enabled flag but no AWS_TUNNELS binding: still off', async () => {
    const res = await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), env({ AWS_ROUTING_ENABLED: '1', AWS_TUNNELS: undefined }));
    expect(res.status).toBe(404);
  });
});

describe('AWS routing enabled: tunnel → preview → bootstrap → signed origin forward', () => {
  it('runs the whole chain and forwards with a gw1 header bound to the epoch', async () => {
    const e = env({ AWS_ROUTING_ENABLED: '1' });
    // unsigned and mis-claimed tunnel calls are refused
    expect((await worker.fetch(new Request('https://api.ezil.work/internal/aws/tunnels', { method: 'POST', body: tunnelBody }), e)).status).toBe(401);
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody, claims({ leaseEpoch: 3 })), e)).status).toBe(401);

    const t = await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e);
    expect(t.status).toBe(200);
    expect(await t.json()).toEqual({ tunnelToken: 'tunnel-token-0123456789' });

    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    const p = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
    expect(p.status).toBe(200);
    const pv = (await p.json()) as Record<string, string>;
    expect(pv.provider).toBe('aws-ec2');
    expect(pv.relay).toEqual({ runtimeId: 'c'.repeat(32), expiresAt: host.relayExpiresAt } as never);
    expect(host.bad).toEqual([]);
    globalThis.fetch = realFetch;
    const boot = new URL(pv.guacamoleUrl!);
    expect(boot.hostname).toBe(`aws-8181-${SID}-aws.ezil.work`);

    const b = await worker.fetch(new Request(boot.toString()), e);
    expect(b.status).toBe(302);
    const cookie = b.headers.get('set-cookie')!.split(';')[0]!;

    const seen: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response('desktop', { status: 200 });
    }) as typeof fetch;
    const now = Math.floor(Date.now() / 1000);
    // First visit: the auto-connect redirect adds neko's usr/embed and a non-secret pwd placeholder.
    const r = await worker.fetch(new Request(`https://aws-8181-${SID}-aws.ezil.work/index.html`, { headers: { cookie } }), e);
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/index.html?usr=EZiL&pwd=ezil-preview&embed=1');
    expect(seen.length).toBe(0);
    const d = await worker.fetch(new Request(`https://aws-8181-${SID}-aws.ezil.work/index.html?usr=EZiL&pwd=ezil-preview&embed=1`, { headers: { cookie } }), e);
    expect(d.status).toBe(200);
    expect(seen[0]!.url).toBe(`https://c-${SID}-g1-e2.${ORIGIN_ZONE}/__p/8181/index.html?usr=EZiL&pwd=ezil-preview&embed=1`);
    const v = await verifyGatewayHeader(seen[0]!.headers.get('x-ezil-gw'), KEY, { computerId: CID, generation: 1, leaseEpoch: 2 }, 'GET', '/__p/8181/index.html', now);
    expect(v).toEqual({ ok: true });
    expect(seen[0]!.headers.get('x-forwarded-host')).toBe(boot.hostname);
    const codeHost = `aws-8443-${SID}-aws.ezil.work`;
    for (const upgrade of [false, true]) {
      const headers = new Headers({
        cookie, origin: `https://${codeHost}`, host: 'evil.example',
        'x-forwarded-host': 'evil.example, other.example', 'x-forwarded-proto': 'http',
        forwarded: 'host=evil.example;proto=http',
      });
      if (upgrade) headers.set('upgrade', 'websocket');
      expect((await worker.fetch(new Request(`https://${codeHost}/vscode`, { headers }), e)).status).toBe(200);
      const forwarded = seen[seen.length - 1]!.headers;
      expect(forwarded.get('x-forwarded-host')).toBe(codeHost);
      expect(forwarded.get('x-forwarded-proto')).toBeNull();
      expect(forwarded.get('forwarded')).toBeNull();
      expect(forwarded.get('origin')).toBe(`https://${codeHost}`);
      expect(forwarded.get('upgrade')).toBe(upgrade ? 'websocket' : null);
    }
  });

  it.each(['matching', 'empty', 'mismatch'])('first browser route verifies %s connectors without a preview open', async (mode) => {
    let checks = 0;
    const deleted: string[] = [];
    const tunnelFetch: FetchLike = async (url, init) => {
      if (init.method === 'DELETE') deleted.push(new URL(url).pathname);
      if (init.method === 'GET' && url.endsWith('/connections')) {
        checks++;
        const origins = mode === 'matching' ? ['13.200.1.2'] : mode === 'empty' ? [] : ['203.0.113.9'];
        return Response.json({ success: true, result: [{ conns: origins.map((origin_ip) => ({ origin_ip })) }] });
      }
      return cfApiFetch(url);
    };
    const e = env({ AWS_ROUTING_ENABLED: '1' }, tunnelFetch);
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
    const cookie = `ezil_preview=${await mintPreviewCookie(SECRET, SID)}`;
    let forwarded = 0;
    globalThis.fetch = (async () => { forwarded++; return new Response('origin'); }) as typeof fetch;
    for (let i = 0; i < 2; i++) {
      const response = await worker.fetch(new Request(`https://aws-8443-${SID}-aws.ezil.work/vscode`, { headers: { cookie } }), e);
      expect(response.status).toBe(mode === 'matching' ? 200 : 502);
      if (mode !== 'matching') expect(await response.json()).toEqual({ ok: false, error: 'aws_origin_unavailable' });
    }
    expect(checks).toBe(1);
    expect(forwarded).toBe(mode === 'matching' ? 2 : 0);
    expect(deleted).toEqual(mode === 'mismatch' ? [
      '/client/v4/zones/zone/dns_records/tid',
      '/client/v4/accounts/acct/cfd_tunnel/tid/connections',
      '/client/v4/accounts/acct/cfd_tunnel/tid',
    ] : []);
  });

  it.each(['empty', 'mismatch'])('preview route preserves the %s connector verdict', async (mode) => {
    const deleted: string[] = [];
    const tunnelFetch: FetchLike = async (url, init) => {
      if (init.method === 'DELETE') deleted.push(new URL(url).pathname);
      if (init.method === 'GET' && url.endsWith('/connections')) {
        const origins = mode === 'empty' ? [] : ['203.0.113.9'];
        return Response.json({ success: true, result: [{ conns: origins.map((origin_ip) => ({ origin_ip })) }] });
      }
      return cfApiFetch(url);
    };
    const e = env({ AWS_ROUTING_ENABLED: '1' }, tunnelFetch);
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
    const response = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
    expect(response.status).toBe(mode === 'empty' ? 503 : 502);
    expect(await response.json()).toEqual({ ok: false,
      error: mode === 'empty' ? 'aws_origin_starting' : 'tunnel_origin_mismatch' });
    expect(deleted).toHaveLength(mode === 'empty' ? 0 : 3);
  });

  it('preview, HTTP and WebSocket requests recheck expired origins and fence mismatches', async () => {
    for (const target of ['preview', 'http', 'websocket']) {
      let now = Date.now();
      let origins = ['13.200.1.2'];
      let checks = 0;
      const deleted: string[] = [];
      const tunnelFetch: FetchLike = async (url, init) => {
        if (init.method === 'DELETE') {
          deleted.push(url.split('/client/v4')[1]!);
          return new Response(JSON.stringify({ success: true, result: null }));
        }
        if (url.endsWith('/connections')) {
          checks++;
          return new Response(JSON.stringify({ success: true, result: [{ conns: origins.map((origin_ip) => ({ origin_ip })) }] }));
        }
        return cfApiFetch(url);
      };
      const e = env({ AWS_ROUTING_ENABLED: '1' }, tunnelFetch, () => now);
      expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
      const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
      expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
      expect(host.bad).toEqual([]);
      expect(checks).toBe(1);
      const cookie = `ezil_preview=${await mintPreviewCookie(SECRET, SID)}`;
      let forwarded = 0;
      globalThis.fetch = (async () => { forwarded++; return new Response('origin'); }) as typeof fetch;
      origins = ['13.200.1.2', '203.0.113.9'];
      now += 60_000;
      const headers = new Headers({ cookie });
      if (target === 'websocket') headers.set('upgrade', 'websocket');
      const request = target === 'preview'
        ? await signed('POST', '/sandbox/preview', previewBody)
        : new Request(`https://aws-8443-${SID}-aws.ezil.work/vscode`, { headers });
      expect((await worker.fetch(request, e)).status).toBe(502);
      expect(checks).toBe(2);
      expect(forwarded).toBe(0);
      expect(deleted).toEqual([
        '/zones/zone/dns_records/tid',
        '/accounts/acct/cfd_tunnel/tid/connections',
        '/accounts/acct/cfd_tunnel/tid',
      ]);
      const retry = await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e);
      expect(retry.status).toBe(409);
      expect(await retry.json()).toEqual({ ok: false, error: 'stale_epoch' });
    }
  });

  it('a Cloudflare bridge hostname still reaches its own dispatcher (not claimed by the AWS hook)', async () => {
    const e = env({ AWS_ROUTING_ENABLED: '1' });
    let called = 0;
    globalThis.fetch = (async () => { called++; return new Response('x'); }) as typeof fetch;
    const res = await worker.fetch(new Request(`https://3002-${SID}-app.ezil.work/preview-status`), e);
    // the bridge's own cookie/token gate answers, exactly as before the hook
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toMatch(/^preview_bootstrap_token/);
    expect(called).toBe(0);
  });
});

describe('neko preview TURN dispatch on the real route', () => {
  const nekoBody = JSON.stringify({ userId: USER, projectId: CID, desktopMode: 'neko' });
  const relay = {
    AWS_ROUTING_ENABLED: '1', SANDBOX_NEKO_ICE_POLICY: 'relay',
    SANDBOX_NEKO_TURN_KEY_ID: 'turn-key-id', SANDBOX_NEKO_TURN_API_TOKEN: 'turn-api-token',
  };

  it('an AWS boot mints exactly the relay config it pushes; a healthy reopen mints nothing', async () => {
    const e = env(relay);
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
    const host = installAwsHost();
    const boot = await worker.fetch(await signed('POST', '/sandbox/preview', nekoBody), e);
    expect(boot.status).toBe(503);
    expect(await boot.json()).toEqual({ ok: false, error: 'aws_desktop_starting', reason: 'config_pushed' });
    expect(host.turnCalls).toBe(1);
    expect(host.pushed!.backend.flatMap((s) => s.urls).every((u) => /^turns?:/.test(u))).toBe(true);
    expect(host.pushed!.neko).toEqual(await deriveNekoCredentials({ SANDBOX_HMAC_SECRET: SECRET }, SID));

    host.configured = true; host.desktop = 'running'; host.ice = 'applied';
    const reopened = await worker.fetch(await signed('POST', '/sandbox/preview', nekoBody), e);
    expect(reopened.status).toBe(200);
    expect(await reopened.json()).toMatchObject({ provider: 'aws-ec2', relay: { runtimeId: 'c'.repeat(32) } });
    expect(host.turnCalls).toBe(1);
    expect(host.paths.filter((p) => p.startsWith('POST /__ezil/control/ice/'))).toHaveLength(1);
    expect(host.bad).toEqual([]);
  });

  it.each(['user', 'computer', 'sandbox', 'signature', 'disabled', 'no registry', 'scope', 'mode', 'missing TURN'])
    ('%s refusal has no TURN, host or namespace side effects', async (refusal) => {
      let namespaceCalls = 0;
      const forbidden = { idFromName: () => { namespaceCalls++; throw new Error('unexpected namespace access'); } };
      const e = env({ ...relay, Sandbox: forbidden, AWS_TUNNELS: forbidden,
        ...(refusal === 'disabled' ? { AWS_ROUTING_ENABLED: undefined } : {}),
        ...(refusal === 'no registry' ? { AWS_TUNNELS: undefined } : {}),
        ...(refusal === 'missing TURN' ? { SANDBOX_NEKO_TURN_KEY_ID: undefined, SANDBOX_NEKO_TURN_API_TOKEN: undefined } : {}),
      });
      const c = claims(refusal === 'user' ? { userId: 'other-user' }
        : refusal === 'computer' ? { computerId: '1b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b' }
        : refusal === 'sandbox' ? { sandboxId: 'guac-other-computer' } : {});
      const raw = refusal === 'scope' ? JSON.stringify({ userId: USER, desktopMode: 'neko' })
        : refusal === 'mode' ? JSON.stringify({ userId: USER, projectId: CID, desktopMode: 'invalid' }) : nekoBody;
      const req = await signed('POST', '/sandbox/preview', raw, c);
      if (refusal === 'signature') req.headers.set('x-ezil-auth', 'v2.invalid.00');
      const host = installAwsHost();
      const res = await worker.fetch(req, e);
      expect(res.status).toBe(refusal === 'missing TURN' ? 412 : ['scope', 'mode'].includes(refusal) ? 400 : 401);
      if (refusal === 'missing TURN') expect(await res.json()).toMatchObject({ error: 'turn_required' });
      if (['user', 'computer', 'sandbox'].includes(refusal)) expect(await res.json()).toMatchObject({ error: 'hmac_v2_identity_mismatch' });
      expect(host.turnCalls).toBe(0); expect(host.paths).toEqual([]); expect(namespaceCalls).toBe(0);
    });

  it.each(['relay', 'diagnostic'])('actual AWS mint failure remains fatal under %s policy', async (policy) => {
    const e = env({ ...relay, SANDBOX_NEKO_ICE_POLICY: policy });
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
    const host = installAwsHost({ turnStatus: 503 });
    const res = await worker.fetch(await signed('POST', '/sandbox/preview', nekoBody), e);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'relay_refresh_failed' });
    expect(host.paths).toEqual(['GET /__ezil/control/desktop']);
    expect(host.turnCalls).toBe(1); expect(host.pushed).toBeUndefined(); expect(host.bad).toEqual([]);
  });

  it.each(['v1', 'v2'])('Cloudflare %s still performs the generic mint and fails closed', async (version) => {
    const host = installAwsHost({ turnStatus: 503 });
    let req: Request;
    if (version === 'v2') {
      req = await signed('POST', '/sandbox/preview', nekoBody, claims({ provider: 'cloudflare', generation: 0, leaseEpoch: 0 }));
    } else {
      const ts = Date.now();
      const token = `t=${ts},v1=${await hmacSha256Hex(SECRET, PREVIEW_TOKEN_PAYLOAD(ts))}`;
      req = new Request('https://api.ezil.work/sandbox/preview', { method: 'POST',
        body: JSON.stringify({ userId: USER, projectId: CID, desktopMode: 'neko', token }) });
    }
    const res = await worker.fetch(req, env(relay));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'turn_unavailable', mode: 'neko' });
    expect(host.turnCalls).toBe(1); expect(host.paths).toEqual([]);
  });
});

describe('AWS desktop relay through the hook (aws-ice)', () => {
  const relayEnv = (over: Record<string, unknown> = {}) => env({
    AWS_ROUTING_ENABLED: '1', SANDBOX_NEKO_TURN_KEY_ID: 'turn-key-id', SANDBOX_NEKO_TURN_API_TOKEN: 'turn-api-token', ...over,
  });
  async function withTunnel(e: never) {
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
  }

  it('a host without a config: TURN minted once, relay-only config with the DERIVED neko values pushed, 503 starting', async () => {
    const e = relayEnv();
    await withTunnel(e);
    const host = installAwsHost();
    const res = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'aws_desktop_starting', reason: 'config_pushed' });
    expect(host.turnCalls).toBe(1);
    expect(host.pushed!.neko).toEqual(await deriveNekoCredentials({ SANDBOX_HMAC_SECRET: SECRET }, SID));
    expect(host.pushed!.backend.flatMap((s) => s.urls).every((u) => /^turns?:/.test(u))).toBe(true);
    expect(host.bad).toEqual([]);
  });

  it.each([300, 1800])('boot uses the clock margin and a renewal 1 s later extends expiry with TTL %i s', async (ttlSeconds) => {
    const issuedAt = 1_800_000_000_000;
    const now = spyOn(Date, 'now').mockReturnValue(issuedAt);
    try {
      const e = relayEnv({ SANDBOX_NEKO_TURN_TTL_SECONDS: String(ttlSeconds) });
      await withTunnel(e);
      const host = installAwsHost();
      const boot = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
      expect(boot.status).toBe(503);
      const bootExpiry = host.pushed!.expiresAt;
      expect(bootExpiry).toBe(relayExpiryFor(issuedAt, ttlSeconds));

      host.configured = true;
      host.desktop = 'running';
      host.ice = 'applied';
      host.relayExpiresAt = bootExpiry;
      now.mockReturnValue(issuedAt + 1000);
      const path = `/sandbox/${SID}/relay-refresh`;
      const renewed = await worker.fetch(await signed('POST', path, JSON.stringify({ runtimeId: 'c'.repeat(32) })), e);
      expect(renewed.status).toBe(200);
      const { expiresAt } = await renewed.json() as { expiresAt: number };
      expect(expiresAt).toBeGreaterThan(bootExpiry);
      // Renewal keeps the clock margin too: the host refuses an expiry beyond 30 min on its own clock.
      expect(expiresAt).toBe(relayExpiryFor(issuedAt + 1000, ttlSeconds));
      expect(host.bad).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it('no TURN provider configured: fail closed (502 turn_unavailable), nothing pushed', async () => {
    const e = relayEnv({ SANDBOX_NEKO_TURN_KEY_ID: undefined, SANDBOX_NEKO_TURN_API_TOKEN: undefined });
    await withTunnel(e);
    const host = installAwsHost();
    const res = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'turn_unavailable' });
    expect(host.pushed).toBeUndefined();
  });

  it('relay-refresh for an AWS computer: read, then renew in place through the gateway', async () => {
    const e = relayEnv();
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    // origin verification happens on the first preview
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    const path = `/sandbox/${SID}/relay-refresh`;
    const got = await worker.fetch(await signed('GET', path, ''), e);
    expect(got.status).toBe(200);
    const state = (await got.json()) as { ok: boolean; runtimeId: string; expiresAt: number };
    expect(state.ok).toBe(true);
    const renewBody = JSON.stringify({ runtimeId: state.runtimeId });
    const renewed = await worker.fetch(await signed('POST', path, renewBody), e);
    expect(renewed.status).toBe(200);
    expect(((await renewed.json()) as { expiresAt: number }).expiresAt).toBe(host.relayExpiresAt);
    expect(host.paths).toContain('POST /__p/8181/api/relay');
    expect(host.bad).toEqual([]);
  });

  /** Records every touch of the Cloudflare Sandbox namespace; any use throws. */
  function sandboxRecorder() {
    const opened: string[] = [];
    const ns = new Proxy({}, { get: (_t, p) => {
      if (typeof p === 'string') opened.push(p);
      return () => { throw new Error('cloudflare sandbox opened'); };
    } });
    return { opened, ns };
  }

  it('focus for an AWS computer is refused as unsupported and never opens a Cloudflare sandbox', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, JSON.stringify({ app: 'code' })), e);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'focus_unsupported' });
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('focus WITHOUT a url for an AWS computer makes no host call at all, even on a host that opens urls', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    for (const body of [JSON.stringify({ app: 'chromium' }), '', 'not json', '[1]', JSON.stringify({ app: 'chromium', url: undefined })]) {
      host.paths.length = 0;
      const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, body), e);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: 'focus_unsupported' });
      expect(host.paths).toEqual([]);
    }
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('focus WITH a loopback url on an OLDER host (no browserOpenUrl) is still focus_unsupported: one status read, no open', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    for (const advertised of [undefined, false]) {
      host.browserOpenUrl = advertised;
      host.paths.length = 0;
      // 3000 is the owner's dev server on AWS, and a valid chromium body: the refusal is the host's, not the URL's.
      const body = JSON.stringify({ app: 'chromium', url: 'http://localhost:3000/a?b=1#c' });
      const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, body), e);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: 'focus_unsupported' });
      expect(host.paths).toEqual(['GET /__ezil/control/desktop']);
    }
    expect(host.openUrlBodies).toBeUndefined();
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('focus WITH a loopback url on a host that advertises browserOpenUrl: one signed delivery of the canonical href', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    host.paths.length = 0;
    const body = JSON.stringify({ app: 'chromium', url: 'http://LOCALHOST:3000/a?b=1#c' });
    const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, body), e);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sandboxId: SID, app: 'chromium', opened: true });
    const delivered = JSON.stringify({ v: 1, url: 'http://localhost:3000/a?b=1#c' });
    expect(host.paths).toEqual(['GET /__ezil/control/desktop', `POST /__ezil/control/open-url/${await sha256Hex(delivered)}`]);
    expect(host.openUrlBodies).toEqual([delivered]);
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('a second ordinary dev port (4173, no proxy config) is delivered on AWS too', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    host.paths.length = 0;
    const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, JSON.stringify({ app: 'chromium', url: 'http://localhost:4173/' })), e);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sandboxId: SID, app: 'chromium', opened: true });
    expect(host.openUrlBodies).toEqual([JSON.stringify({ v: 1, url: 'http://localhost:4173/' })]);
    expect(host.bad).toEqual([]);
  });

  it('a LEGACY v1 token with a url is 401 hmac_v2_required before the status read or any delivery', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    const v1 = async () => {
      const ts = Date.now();
      return `t=${ts},v1=${await hmacSha256Hex(SECRET, PREVIEW_TOKEN_PAYLOAD(ts))}`;
    };
    for (const url of ['http://localhost:4173/', 'http://localhost:3000/a?b=1#c']) {
      host.paths.length = 0;
      const res = await worker.fetch(new Request(`https://api.ezil.work/sandbox/${SID}/focus`, {
        method: 'POST', headers: { authorization: `Bearer ${await v1()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ app: 'chromium', url }),
      }), e);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: 'hmac_v2_required' });
      expect(host.paths).toEqual([]);
    }
    expect(host.openUrlBodies).toBeUndefined();
    // Positive control: the same legacy token, focus-only, is the unchanged AWS answer (no host call).
    const res = await worker.fetch(new Request(`https://api.ezil.work/sandbox/${SID}/focus`, {
      method: 'POST', headers: { authorization: `Bearer ${await v1()}` }, body: JSON.stringify({ app: 'chromium' }),
    }), e);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'focus_unsupported' });
    expect(host.paths).toEqual([]);
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('a v2 url focus for ANOTHER sandbox is refused before the status read', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    host.paths.length = 0;
    const other = claims({ sandboxId: 'guac-u0a0a0a0a0a0a0a0-1b0b0b0b0b0b4b0b' });
    const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, JSON.stringify({ app: 'chromium', url: 'http://localhost:4173/' }), other), e);
    expect(res.status).toBe(401);
    expect(host.paths).toEqual([]);
    expect(host.openUrlBodies).toBeUndefined();
    expect(rec.opened).toEqual([]);
  });

  it('Code\'s workbench through the whole Worker: the link bridge only when the host\'s signed status advertises browserOpenUrl', async () => {
    const e = relayEnv();
    await withTunnel(e);
    const cookie = `ezil_preview=${await mintPreviewCookie(SECRET, SID)}`;
    const workbench = '<!DOCTYPE html><html><head><script nonce="0f3c1e9a-8b7d-4c2e-9f10-3a5b6c7d8e9f">x()</script></head><body></body></html>';
    for (const advertised of [true, false, undefined]) {
      const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', ...(advertised === undefined ? {} : { browserOpenUrl: advertised }) });
      const hostFetch = globalThis.fetch;
      // The fake host verifies and records every call; code-server's answer for the document is the workbench page.
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await hostFetch(input, init);
        return new URL(String(input)).pathname === '/__p/8443/' ? new Response(workbench, { headers: { 'content-type': 'text/html' } }) : res;
      }) as typeof fetch;
      const res = await worker.fetch(new Request(`https://aws-8443-${SID}-aws.ezil.work/?folder=/workspace`, { headers: { cookie, 'sec-fetch-dest': 'iframe' } }), e);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect({ advertised, link: html.includes('data-ezil-link-bridge') }).toEqual({ advertised, link: advertised === true });
      expect(html).toContain('data-ezil-folder-bridge');
      expect(host.paths.toSorted()).toEqual(['GET /__ezil/control/desktop', 'GET /__p/8443/']);
      expect(host.bad).toEqual([]);
    }
  });

  it('a url refused by the AWS rules is a 400 before any host call', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    const cases: Array<[unknown, string, number, string?]> = [
      ['http://localhost:9222/json', 'reserved_port', 400],
      ['http://user:pw@localhost:3000/', 'invalid_url', 400],
      ['http://localhost.evil.com:3000/', 'invalid_url', 400],
      ['http://169.254.169.254/latest/meta-data/', 'invalid_url', 400],
      ['http://localhost:3000/?q=`id`', 'invalid_url', 400],
      [null, 'invalid_url', 400],
      ['http://localhost:3000/', 'invalid_url', 400, 'vscode'],
    ];
    for (const [url, error, status, app = 'chromium'] of cases) {
      host.paths.length = 0;
      const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, JSON.stringify({ app, url })), e);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ ok: false, sandboxId: SID, app, error });
      expect(host.paths).toEqual([]);
    }
    expect(rec.opened).toEqual([]);
  });

  it('host answers map to browser_open_failed / focus_switch_failed, never forwarding host detail', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', browserOpenUrl: true });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    const cases: Array<[{ status: number; body: unknown }, number, string]> = [
      [{ status: 409, body: { ok: false, error: 'browser_open_failed' } }, 502, 'browser_open_failed'],
      [{ status: 409, body: { ok: false, error: 'focus_switch_failed' } }, 502, 'focus_switch_failed'],
      [{ status: 409, body: { ok: false, error: 'desktop_unavailable' } }, 502, 'browser_open_failed'],
      [{ status: 503, body: { ok: false, error: 'agent_unavailable' } }, 502, 'browser_open_failed'],
      [{ status: 404, body: { ok: false, error: 'not_found' } }, 502, 'browser_open_failed'],
      [{ status: 200, body: { ok: false, detail: 'secret stderr' } }, 502, 'browser_open_failed'],
      [{ status: 400, body: { ok: false, error: 'open_url_invalid' } }, 400, 'invalid_url'],
    ];
    for (const [answer, status, error] of cases) {
      host.openUrlAnswer = answer;
      const body = JSON.stringify({ app: 'chromium', url: 'http://127.0.0.1:3000/' });
      const res = await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, body), e);
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ ok: false, sandboxId: SID, app: 'chromium', error });
      expect(text).not.toContain('secret');
    }
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('screen read and resize for an AWS computer go to its neko through the gateway, never a Cloudflare sandbox', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied', screen: { width: 1024, height: 768 } });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    const read = await worker.fetch(await signed('GET', `/sandbox/${SID}/screen`, ''), e);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ ok: true, sandboxId: SID, width: 1024, height: 768 });
    const set = await worker.fetch(await signed('POST', `/sandbox/${SID}/screen`, JSON.stringify({ width: 1920, height: 1080 })), e);
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ ok: true, width: 1920, height: 1080 });
    expect(host.screen).toEqual({ width: 1920, height: 1080 });
    expect(host.paths).toContain('POST /__p/8181/api/room/screen');
    expect(rec.opened).toEqual([]);
    expect(host.bad).toEqual([]);
  });

  it('screen for an AWS computer whose desktop is not running yet is screen_starting (no neko call)', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    host.desktop = 'starting';
    host.paths.length = 0;
    const res = await worker.fetch(await signed('GET', `/sandbox/${SID}/screen`, ''), e);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, sandboxId: SID, error: 'screen_starting' });
    expect(host.paths.some((p) => p.includes('/api/'))).toBe(false);
    expect(rec.opened).toEqual([]);
  });

  it('focus and screen with v2 claims for ANOTHER sandbox are refused before any host call', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    const other = claims({ sandboxId: 'guac-u0a0a0a0a0a0a0a0-1b0b0b0b0b0b4b0b' });
    expect((await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, JSON.stringify({ app: 'code' }), other), e)).status).toBe(401);
    expect((await worker.fetch(await signed('GET', `/sandbox/${SID}/screen`, '', other), e)).status).toBe(401);
    expect(host.paths).toEqual([]);
    expect(rec.opened).toEqual([]);
  });

  it('positive control: with AWS routing on, a computer WITHOUT a tunnel keeps the Cloudflare path', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    installAwsHost();
    const cf = 'guac-u0a0a0a0a0a0a0a0-2b0b0b0b0b0b4b0b';
    const c = claims({ sandboxId: cf, provider: 'cloudflare' });
    await worker.fetch(await signed('POST', `/sandbox/${cf}/focus`, JSON.stringify({ app: 'code' }), c), e);
    await worker.fetch(await signed('GET', `/sandbox/${cf}/screen`, '', c), e);
    expect(rec.opened.length).toBeGreaterThan(0);
  });

  /** Every AWS-claimed control route, signed for `c`. */
  async function awsControls(e: never, c = claims()) {
    return [
      await worker.fetch(await signed('POST', `/sandbox/${SID}/focus`, JSON.stringify({ app: 'code' }), c), e),
      await worker.fetch(await signed('GET', `/sandbox/${SID}/screen`, '', c), e),
      await worker.fetch(await signed('POST', `/sandbox/${SID}/screen`, JSON.stringify({ width: 1920, height: 1080 }), c), e),
      await worker.fetch(await signed('GET', `/sandbox/${SID}/relay-refresh`, '', c), e),
    ];
  }

  it('Codex PR #200: an AWS-claimed control with NO tunnel record is refused, never served by a Cloudflare sandbox', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    const host = installAwsHost();
    for (const res of await awsControls(e)) {
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ ok: false, error: 'aws_origin_unavailable' });
    }
    expect(rec.opened).toEqual([]);
    expect(host.paths).toEqual([]);
  });

  it('an AWS-claimed control for a fenced or replaced epoch is refused, never Cloudflare', async () => {
    const rec = sandboxRecorder();
    const e = relayEnv({ Sandbox: rec.ns });
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    for (const res of await awsControls(e, claims({ leaseEpoch: 3 }))) {
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ ok: false, error: 'aws_origin_unavailable' });
    }
    expect(rec.opened).toEqual([]);
    expect(host.paths).toEqual([]);
  });

  it('with AWS routing OFF an AWS-claimed control is refused too (never falls back to Cloudflare)', async () => {
    const rec = sandboxRecorder();
    const e = env({ Sandbox: rec.ns });
    for (const res of await awsControls(e)) expect(res.status).toBe(502);
    expect(rec.opened).toEqual([]);
  });

  it('relay-refresh with v2 claims for ANOTHER sandbox is refused before any host call', async () => {
    const e = relayEnv();
    await withTunnel(e);
    const host = installAwsHost({ configured: true, desktop: 'running', ice: 'applied' });
    const other = 'guac-u0a0a0a0a0a0a0a0-1b0b0b0b0b0b4b0b';
    const res = await worker.fetch(await signed('GET', `/sandbox/${SID}/relay-refresh`, '', claims({ sandboxId: other })), e);
    expect(res.status).toBe(401);
    expect(host.paths).toEqual([]);
  });
});


describe('AWS AI signed boot delivery', () => {
  it.each(['on', 'off'])('pushes a scoped token through signed control, stable on retry and rotated after reboot (proxy %s)', async (flag) => {
    const e = env({ AWS_ROUTING_ENABLED: '1', SANDBOX_AI_PROXY: flag, SANDBOX_NEKO_TURN_KEY_ID: 'turn-key-id', SANDBOX_NEKO_TURN_API_TOKEN: 'turn-api-token' });
    await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e);
    const host = installAwsHost({ bootId: '11111111-1111-4111-8111-111111111111', configured: true, desktop: 'running', ice: 'applied', aiConfigured: false });
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(503);
    const first = host.pushed!.ai!;
    expect(first.baseUrl).toBe(`https://aws-8443-${SID}-aws.ezil.work/ai/v1`);
    const ns = (e as { AWS_TUNNELS: { get(id: string): AwsTunnelRegistry } }).AWS_TUNNELS;
    const rec = await (await ns.get(SID).fetch(new Request('https://aws-tunnels/get'))).json() as { record: { aiProxyNonce: string } };
    expect(first.proxyToken).toBe(await deriveAiProxyToken(SECRET, SID, rec.record.aiProxyNonce));
    const pushes = () => host.paths.filter((p) => p.startsWith('POST /__ezil/control/ice/')).length;
    // The running desktop applies it only through a restart: later asks wait for it, never push again.
    for (let i = 0; i < 3; i++) {
      const again = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
      expect([again.status, await again.json()]).toEqual([503, { ok: false, error: 'aws_desktop_starting', reason: 'config_pending' }]);
    }
    expect(pushes()).toBe(1);
    // A retry that does push again for the same boot (its config gone while the desktop is down) keeps the token.
    host.desktop = 'absent'; host.configured = false;
    await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
    expect(pushes()).toBe(2);
    expect(host.pushed!.ai).toEqual(first);
    host.desktop = 'running'; host.configured = true;
    host.bootId = '22222222-2222-4222-8222-222222222222';
    await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
    expect(host.pushed!.ai!.proxyToken).not.toBe(first.proxyToken);
    host.aiConfigured = true;
    const count = host.turnCalls;
    expect((await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e)).status).toBe(200);
    expect(host.turnCalls).toBe(count);
    expect(host.bad).toEqual([]);
  });
});

describe('AWS Code surface through the hook', () => {
  it('Code and the desktop window asking together push once; Code waits for the restart that applies it, then answers without neko', async () => {
    const e = env({ AWS_ROUTING_ENABLED: '1', SANDBOX_NEKO_TURN_KEY_ID: 'turn-key-id', SANDBOX_NEKO_TURN_API_TOKEN: 'turn-api-token' });
    await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e);
    const host = installAwsHost({ bootId: '11111111-1111-4111-8111-111111111111', configured: true, desktop: 'running', ice: 'applied',
      aiConfigured: false, codeUp: true, nekoDown: true });
    const pushes = () => host.paths.filter((p) => p.startsWith('POST /__ezil/control/ice/')).length;
    const starting = (reason: string) => ({ ok: false, error: 'aws_desktop_starting', reason });
    const logs: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    try {
      const codeBody = JSON.stringify({ userId: USER, projectId: CID, surface: 'code' });
      const ask = async (b: string) => {
        const r = await worker.fetch(await signed('POST', '/sandbox/preview', b), e);
        return [r.status, await r.json() as Record<string, unknown>] as const;
      };
      // Both read "no push" for this boot; the registry lets exactly one of them push.
      const both = await Promise.all([ask(codeBody), ask(previewBody)]);
      expect(both.map(([s]) => s)).toEqual([503, 503]);
      expect(both.map(([, b]) => b.reason).sort()).toEqual(['config_pending', 'config_pushed']);
      expect(pushes()).toBe(1);
      expect(host.pushed!.ai!.baseUrl).toBe(`https://aws-8443-${SID}-aws.ezil.work/ai/v1`);
      // Until the host restarts the desktop with it (code-server restarts with it), Code never answers 200.
      for (const b of [codeBody, previewBody, codeBody]) expect(await ask(b)).toEqual([503, starting('config_pending')]);
      expect(pushes()).toBe(1);
      expect(host.paths).not.toContain('GET /__p/8443/healthz');
      // Applied; neko still booting: Code answers (no relay fields), the desktop window still waits.
      host.aiConfigured = true;
      const [status, body] = await ask(codeBody);
      expect(status).toBe(200);
      expect(String(body.codePreviewUrl)).toContain(`https://aws-8443-${SID}-aws.ezil.work/preview-bootstrap?token=`);
      expect([body.relay, body.turnRelay]).toEqual([undefined, undefined]);
      expect(await ask(previewBody)).toEqual([503, starting('desktop_starting')]);
      expect(pushes()).toBe(1);
      // Each non-200 answer is logged with its code and reason (never a URL or token).
      const details = logs.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
        .filter((ev) => ev?.event === 'sandbox.preview.aws').map((ev) => ev!.detail);
      expect(details).toEqual(expect.arrayContaining(['aws_desktop_starting:config_pushed', 'aws_desktop_starting:config_pending',
        'aws_desktop_starting:desktop_starting']));
      for (const d of details) expect(String(d)).not.toMatch(/https?:|token/i);
      // The surface is part of the signed body: a body changed after signing is refused.
      const forged = await signed('POST', '/sandbox/preview', previewBody);
      const tampered = new Request(forged.url, { method: 'POST', body: codeBody, headers: forged.headers });
      expect((await worker.fetch(tampered, e)).status).toBe(401);
    } finally {
      log.mockRestore();
    }
    expect(host.bad).toEqual([]);
  });
});

describe('AWS desktop config push bound through the hook', () => {
  it('a push never applied ends in aws_desktop_config_unapplied; a Restart then waits for its own config instead of failing', async () => {
    const t0 = 1_800_000_000_000;
    const now = spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const e = env({ AWS_ROUTING_ENABLED: '1', SANDBOX_NEKO_TURN_KEY_ID: 'turn-key-id', SANDBOX_NEKO_TURN_API_TOKEN: 'turn-api-token' });
      await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e);
      const host = installAwsHost({ bootId: '11111111-1111-4111-8111-111111111111', configured: true, desktop: 'running', ice: 'applied',
        aiConfigured: false });
      const ask = async () => {
        const r = await worker.fetch(await signed('POST', '/sandbox/preview', previewBody), e);
        return [r.status, await r.json()];
      };
      const pending = [503, { ok: false, error: 'aws_desktop_starting', reason: 'config_pending' }];
      const pushes = () => host.paths.filter((p) => p.startsWith('POST /__ezil/control/ice/')).length;
      expect(await ask()).toEqual([503, { ok: false, error: 'aws_desktop_starting', reason: 'config_pushed' }]);
      now.mockReturnValue(t0 + AWS_DESKTOP_CONFIG_APPLY_MS - 1_000);
      expect(await ask()).toEqual(pending);
      now.mockReturnValue(t0 + AWS_DESKTOP_CONFIG_APPLY_MS);
      expect(await ask()).toEqual([502, { ok: false, error: 'aws_desktop_config_unapplied' }]);
      expect(pushes()).toBe(1);
      // The user's Restart stages its own fresh config and asks the host to restart the desktop:
      // the next opens wait for that restart (no push of ours to re-arm it), they do not fail.
      const restart = await worker.fetch(await signed('POST', `/sandbox/${SID}/restart`, JSON.stringify({ requestId: 'b'.repeat(64) })), e);
      expect(restart.status).toBe(202);
      expect(pushes()).toBe(2);
      expect(await ask()).toEqual(pending);
      now.mockReturnValue(t0 + 2 * AWS_DESKTOP_CONFIG_APPLY_MS - 1_000);
      expect(await ask()).toEqual(pending);
      expect(pushes()).toBe(2);
      host.aiConfigured = true;
      expect((await ask())[0]).toBe(200);
      expect(host.bad).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });
});

describe('AWS restart route registration', () => {
  it('routes signed retries to the host and refuses unsigned, foreign and fenced requests', async () => {
    const e = env({ AWS_ROUTING_ENABLED: '1', SANDBOX_NEKO_TURN_KEY_ID: 'turn-key-id', SANDBOX_NEKO_TURN_API_TOKEN: 'turn-api-token' });
    expect((await worker.fetch(await signed('POST', '/internal/aws/tunnels', tunnelBody), e)).status).toBe(200);
    await verifyAwsTunnelOrigin(name => (e as { AWS_TUNNELS: { get(id: string): AwsTunnelRegistry } }).AWS_TUNNELS.get(name), SID);
    const host = installAwsHost({ bootId: '11111111-1111-4111-8111-111111111111', desktop: 'running', ice: 'applied', aiConfigured: true });
    const path = `/sandbox/${SID}/restart`;
    const body = JSON.stringify({ requestId: 'a'.repeat(64) });
    let originalAi: unknown;
    for (let i = 0; i < 2; i++) {
      const r = await worker.fetch(await signed('POST', path, body), e);
      expect(r.status).toBe(202);
      expect(await r.json()).toEqual({ ok: true, outcome: 'restart_requested' });
      expect(host.pushed!.neko).toEqual(await deriveNekoCredentials(e, SID));
      expect(host.pushed!.ai?.baseUrl).toBe(`https://aws-8443-${SID}-aws.ezil.work/ai/v1`);
      if (i === 0) originalAi = host.pushed!.ai;
      else expect(host.pushed!.ai).toEqual(originalAi);
    }
    expect(host.paths.filter(p => p.includes('/restart-desktop/'))).toEqual(Array(2).fill(`POST /__ezil/control/restart-desktop/${'a'.repeat(64)}`));
    expect(host.paths.map(p => p.split('/')[3])).toEqual(['desktop', 'ice', 'restart-desktop', 'desktop', 'ice', 'restart-desktop']);
    expect(host.turnCalls).toBe(2);
    expect(host.bad).toEqual([]);
    expect((await worker.fetch(new Request(`https://api.ezil.work${path}`, { method: 'POST', body }), e)).status).toBe(401);
    expect((await worker.fetch(await signed('POST', path, body, claims({ leaseEpoch: 99 })), e)).status).toBe(502);
    expect((await worker.fetch(await signed('POST', path, JSON.stringify({ requestId: 'a'.repeat(64), action: 'exec' })), e)).status).toBe(400);
    expect(host.paths).toHaveLength(6);
  });
});
