/**
 * `POST /sandbox/:name/panel-intent` through the Worker's REAL `fetch()` entrypoint (index.ts), not
 * `handleAwsPanelIntent` alone: the v2 pre-check, `authorizeSignedControlRequest`, `awsControlTarget`
 * and the default-off policy gate, in route-table order. The AWS host is a recording fake that
 * verifies the gw1 header; the Python host contract is aws-panel-intent.test.ts. No network.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

// Must be registered before `./index.ts` is imported (route-auth.test.ts explains why).
mock.module('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
  RpcStub: class {},
  env: {},
}));

import { decodeControlKey, verifyGatewayHeader, type AwsTunnelRecord } from './aws-origin';
import { ownerSandboxId, PANEL_INTENT_CONTROL_PREFIX } from './aws-panel-intent';
import { mintPreviewTokenV2, type PreviewTokenV2Claims } from './hmac';

type WorkerFetch = { fetch(request: Request, env: unknown): Promise<Response> };

const SECRET = 'panel-intent-route-secret';
const OWNER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_USER = 'cccccccc-dddd-4eee-8fff-000000000000';
const COMPUTER = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const SANDBOX = ownerSandboxId(OWNER, COMPUTER);
const BOOT = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const OP = '11111111-2222-4333-8444-555555555555';
const FG = 'claude-opus-5-5', SMALL = 'claude-haiku-5-5';
const ZONE = 'origin.ezil.work';
const API = 'https://api-desktop-staging.ezil.work';
const PATH = `/sandbox/${SANDBOX}/panel-intent`;
const BODY = JSON.stringify({ operationId: OP, models: { foreground: FG, small: SMALL } });
const record: AwsTunnelRecord = {
  computerId: COMPUTER, sandboxId: SANDBOX, generation: 3, leaseEpoch: 7,
  instanceId: 'i-0123456789abcdef0', region: 'ap-south-1', publicIp: '13.200.1.2', tunnelId: 't', dnsRecordId: 'd', hostname: '',
  controlKey: Buffer.alloc(32, 7).toString('base64'), createdAt: 0, originVerified: true,
};

let worker: WorkerFetch;
let hostCalls: Array<{ method: string; host: string; path: string; gwOk: boolean; body: string }>;
let sandboxOpens: string[];
let tunnelRecord: AwsTunnelRecord | null;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  worker = ((await import('./index')) as unknown as { default: WorkerFetch }).default;
  hostCalls = [];
  sandboxOpens = [];
  tunnelRecord = record;
  // The AWS host: GW-5 desktop status, then the intent store's exact acknowledgment.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    const gw = new Headers(init?.headers).get('x-ezil-gw');
    const gwOk = (await verifyGatewayHeader(gw, decodeControlKey(record.controlKey)!, record, method, u.pathname,
      Math.floor(Date.now() / 1000))).ok;
    const body = String(init?.body ?? '');
    hostCalls.push({ method, host: u.hostname, path: u.pathname, gwOk, body });
    if (u.pathname === '/__ezil/control/desktop') {
      return Response.json({ ok: true, desktop: 'running', ice: 'applied', configured: true, expiresAt: null, bootId: BOOT });
    }
    const { intent } = JSON.parse(body) as { intent: { operationId: string; notAfter: number } };
    return Response.json({ ok: true, state: 'stored', operationId: intent.operationId, notAfter: intent.notAfter });
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

function env(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    SANDBOX_HMAC_SECRET: SECRET, SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work',
    AWS_ROUTING_ENABLED: 'on', AWS_ORIGIN_ZONE: ZONE, AWS_ORIGIN_ZONE_ALLOWLIST: ZONE,
    PANEL_INTENT_FOREGROUND_MODELS: FG, PANEL_INTENT_SMALL_MODELS: SMALL,
    // The AWS route must never open (and so wake) a Cloudflare Sandbox of the same name.
    Sandbox: { idFromName: (n: string) => { sandboxOpens.push(n); return n; }, get: () => { throw new Error('sandbox opened'); } },
    AWS_TUNNELS: { idFromName: (id: string) => id, get: (id: string) => ({ fetch: async () =>
      Response.json({ record: tunnelRecord && tunnelRecord.sandboxId === id ? tunnelRecord : null }) }) },
    ...over,
  };
}

async function signed(claims: Partial<PreviewTokenV2Claims> = {}, opts: { body?: string; signedBody?: string; path?: string;
  origin?: string; method?: string } = {}): Promise<Request> {
  const path = opts.path ?? PATH, body = opts.body ?? BODY, method = opts.method ?? 'POST';
  const token = await mintPreviewTokenV2(SECRET, { ts: Date.now(), sandboxId: SANDBOX, computerId: COMPUTER, userId: OWNER,
    provider: 'aws-ec2', store: '', generation: 3, leaseEpoch: 7, ...claims }, { method, path, body: opts.signedBody ?? body });
  return new Request(`${opts.origin ?? API}${path}`, { method, headers: { 'x-ezil-auth': token, 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body }) });
}

const intentDeliveries = () => hostCalls.filter((c) => c.path.startsWith(PANEL_INTENT_CONTROL_PREFIX));

describe('panel-intent through worker.fetch', () => {
  it('delivers an owner intent for the live AWS tunnel: gw1-signed status read, then one signed delivery; no MAC returned', async () => {
    const res = await worker.fetch(await signed(), env());
    expect(res.status).toBe(201);
    const out = await res.json() as Record<string, unknown>;
    expect(out).toEqual({ ok: true, outcome: 'intent_delivered', operationId: OP, notAfter: expect.any(Number) });
    expect(JSON.stringify(out)).not.toContain('mac');
    expect(hostCalls.map((c) => [c.method, c.path.startsWith(PANEL_INTENT_CONTROL_PREFIX) ? PANEL_INTENT_CONTROL_PREFIX : c.path]))
      .toEqual([['GET', '/__ezil/control/desktop'], ['POST', PANEL_INTENT_CONTROL_PREFIX]]);
    expect(hostCalls.every((c) => c.gwOk && c.host === `c-${SANDBOX}-g3-e7.${ZONE}`)).toBe(true);
    const delivered = JSON.parse(intentDeliveries()[0]!.body) as { intent: Record<string, unknown> };
    expect(delivered.intent).toMatchObject({ ownerUserId: OWNER, computerId: COMPUTER, generation: 3, leaseEpoch: 7, bootId: BOOT,
      models: { foreground: FG, small: SMALL } });
    expect(sandboxOpens).toEqual([]);
  });

  // The app maps exactly 404 + error `panel_intent_disabled` to "not enabled" (app claude-panel-intent.ts), so the
  // code must survive index.ts `json()`'s public-code filter rather than become `internal_error`.
  it('is off by default: no allowlist, one list only, or an invalid model list is 404 before auth or any host call', async () => {
    for (const over of [
      { PANEL_INTENT_FOREGROUND_MODELS: undefined, PANEL_INTENT_SMALL_MODELS: undefined },
      { PANEL_INTENT_SMALL_MODELS: undefined },
      { PANEL_INTENT_FOREGROUND_MODELS: '' },
      { PANEL_INTENT_FOREGROUND_MODELS: 'gpt-5' },
    ]) {
      const res = await worker.fetch(await signed(), env(over));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: 'panel_intent_disabled' });
    }
    expect(hostCalls).toEqual([]);
  });

  it('refuses unsigned, tampered, wrong-secret, wrong-sandbox and query-carrying requests with 401 and no host call', async () => {
    const unsigned = new Request(API + PATH, { method: 'POST', body: BODY, headers: { 'content-type': 'application/json' } });
    const wrongSecret = new Request(API + PATH, { method: 'POST', body: BODY, headers: { 'x-ezil-auth': await mintPreviewTokenV2(
      'other-secret', { ts: Date.now(), sandboxId: SANDBOX, computerId: COMPUTER, userId: OWNER, provider: 'aws-ec2', store: '',
        generation: 3, leaseEpoch: 7 }, { method: 'POST', path: PATH, body: BODY }) } });
    const other = ownerSandboxId(OTHER_USER, COMPUTER);
    const signedQuery = await signed();
    for (const req of [
      unsigned,
      wrongSecret,
      await signed({}, { signedBody: BODY.replace(FG, SMALL) }),
      await signed({ sandboxId: other }),
      new Request(API + PATH + '?x=1', { method: 'POST', body: BODY, headers: signedQuery.headers }),
    ]) {
      expect((await worker.fetch(req, env())).status).toBe(401);
    }
    expect(hostCalls).toEqual([]);
  });

  it('binds the caller to the tunnel and the owner: other epoch, non-owner, Cloudflare claims or routing off never deliver', async () => {
    // A stale epoch is refused by awsControlTarget before any host call.
    expect((await worker.fetch(await signed({ leaseEpoch: 6 }), env())).status).toBe(502);
    // Same computer and epoch, but the token's user does not own this sandbox.
    const notOwner = await worker.fetch(await signed({ userId: OTHER_USER }), env());
    expect(notOwner.status).toBe(403);
    expect(await notOwner.json()).toMatchObject({ outcome: 'not_owner' });
    // A Cloudflare computer token is not an AWS intent authority, and there is no Cloudflare panel route.
    const cloudflare = { provider: 'cloudflare' as const, generation: 0, leaseEpoch: 0 };
    const cfOnAws = await worker.fetch(await signed(cloudflare), env());
    expect(cfOnAws.status).toBe(401);
    expect(await cfOnAws.json()).toEqual({ ok: false, error: 'panel_intent_claims_mismatch' });
    const cfOnly = await worker.fetch(await signed(cloudflare), env({ AWS_ROUTING_ENABLED: 'off' }));
    expect(cfOnly.status).toBe(404);
    expect(await cfOnly.json()).toEqual({ ok: false, error: 'panel_intent_unsupported' });
    for (const over of [{ AWS_ROUTING_ENABLED: 'off' }, { AWS_ORIGIN_ZONE_ALLOWLIST: '' }, { AWS_TUNNELS: undefined }]) {
      expect((await worker.fetch(await signed(), env(over))).status).toBe(502);
    }
    tunnelRecord = null;
    expect((await worker.fetch(await signed(), env())).status).toBe(502);
    expect(hostCalls).toEqual([]);
    expect(sandboxOpens).toEqual([]);
  });

  it('only the configured models: an unlisted or swapped pair is 403 model_not_offered after a status-free check', async () => {
    for (const models of [{ foreground: 'claude-sonnet-5-5', small: SMALL }, { foreground: SMALL, small: FG }]) {
      const body = JSON.stringify({ operationId: OP, models });
      const res = await worker.fetch(await signed({}, { body }), env());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ outcome: 'model_not_offered' });
    }
    expect(hostCalls).toEqual([]);
  });

  it('a redacted 503 when the host does not acknowledge the exact intent', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = new URL(input instanceof Request ? input.url : input);
      hostCalls.push({ method: 'x', host: u.hostname, path: u.pathname, gwOk: true, body: '' });
      return u.pathname === '/__ezil/control/desktop'
        ? Response.json({ ok: true, desktop: 'running', ice: 'applied', configured: true, expiresAt: null, bootId: BOOT })
        : Response.json({ ok: false, error: 'panel_intent_boot_mismatch' }, { status: 409 });
    }) as typeof fetch;
    const res = await worker.fetch(await signed(), env());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, outcome: 'panel_intent_unavailable' });
  });

  it('leaves every other method and the AWS browser hostname to their own routes: no intent is ever delivered', async () => {
    expect((await worker.fetch(await signed({}, { method: 'GET' }), env())).status).not.toBe(201);
    const browserHost = `https://aws-8443-${SANDBOX}-aws.ezil.work`;
    const viaBrowser = await worker.fetch(await signed({}, { origin: browserHost }), env());
    expect(viaBrowser.status).not.toBe(201);
    expect(intentDeliveries()).toEqual([]);
  });
});
