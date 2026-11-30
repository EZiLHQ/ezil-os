/**
 * AWS private Code workbench (./aws-profile-editor): the dormant boot token only for a host that
 * accepts it, the OS-signed admission bound to the live epoch, the registry grant's lifetime rules,
 * and the shared bridge helper fed only this epoch's active grant.
 */
import { describe, expect, it } from 'bun:test';
import { deriveAiProxyToken } from './ai-proxy';
import type { AwsDesktopStatus } from './aws-ice';
import type { AwsProfileGrant, AwsTunnelRecord } from './aws-origin';
import { awsPrivateEditorGrant, awsProfileEditorBootToken, awsProfileGrantBinding, handleAwsProfileEditorAdmission } from './aws-profile-editor';
import { createAwsTunnelService, type TunnelStorage } from './aws-tunnels';
import { deriveEditorBridgeToken, handleEditorBridgeRequest, privateEditorNonce } from './editor-bridge';
import type { PreviewTokenV2Claims } from './hmac';
import { PROFILE_EDITOR_TTL_MS } from './profile-editor-admission';

const SECRET = 'aws-profile-editor-test-secret';
const USER = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const CID = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const SID = 'guac-0a0a0a0a0a0a4a0a-0b0b0b0b0b0b4b0b';
const NONCE = '33333333-3333-4333-8333-333333333333';
const NOW = 1_800_000_000_000;

const record = (over: Partial<AwsTunnelRecord> = {}): AwsTunnelRecord => ({
  computerId: CID, sandboxId: SID, generation: 1, leaseEpoch: 2, instanceId: 'i-0123456789abcdef0', region: 'ap-south-1',
  publicIp: '13.200.1.2', tunnelId: 't', dnsRecordId: 'd', hostname: 'h', controlKey: 'k', createdAt: 1, originVerified: true,
  aiProxyNonce: NONCE, aiBootId: '11111111-1111-4111-8111-111111111111', ...over,
});
const claims = (over: Partial<PreviewTokenV2Claims> = {}): PreviewTokenV2Claims => ({
  ts: NOW, sandboxId: SID, computerId: CID, userId: USER, provider: 'aws-ec2', store: '', generation: 1, leaseEpoch: 2, ...over,
});
const status = (over: Partial<AwsDesktopStatus> = {}): AwsDesktopStatus => ({
  configured: true, expiresAt: NOW + 1_000_000, desktop: 'running', ice: 'applied', unit: 'active', restartsExhausted: false,
  bootId: '11111111-1111-4111-8111-111111111111', aiConfigured: true, profileEditor: true, profileEditorConfigured: true, ...over,
});
const grant = (over: Partial<AwsProfileGrant> = {}): AwsProfileGrant => ({
  userId: USER, computerId: CID, sandboxId: SID, generation: 1, leaseEpoch: 2, store: '', expiresAt: NOW + PROFILE_EDITOR_TTL_MS, ...over,
});

describe('boot token: only to a host that accepts it, only while the staging flag is on', () => {
  it('is the private derivation of this boot nonce, distinct from the standard bridge and AI tokens', async () => {
    const out = await awsProfileEditorBootToken(SECRET, SID, NONCE, true, true);
    expect(out.profileEditorToken).toBe(await deriveEditorBridgeToken(SECRET, SID, 'profile:' + NONCE));
    expect(out.profileEditorToken).toMatch(/^[0-9a-f]{64}$/);
    expect(out.profileEditorToken).not.toBe(await deriveEditorBridgeToken(SECRET, SID, NONCE));
    expect(out.profileEditorToken).not.toBe(await deriveAiProxyToken(SECRET, SID, NONCE));
  });
  it.each([[false, true], [true, false], [false, false]])('host accepts %p, flag %p: no key at all', async (host, flag) => {
    expect(await awsProfileEditorBootToken(SECRET, SID, NONCE, host, flag)).toEqual({});
  });
});

describe('admission binding: the full OS-signed placement of this live epoch', () => {
  it('binds subject, computer, sandbox, generation, lease epoch and store', () => {
    expect(awsProfileGrantBinding(claims({ store: 'eu' as never }), record())).toEqual(
      { userId: USER, computerId: CID, sandboxId: SID, generation: 1, leaseEpoch: 2, store: 'eu' });
  });
  it.each([
    ['cloudflare provider', { provider: 'cloudflare' as const }], ['other generation', { generation: 2 }], ['other lease', { leaseEpoch: 3 }],
    ['other computer', { computerId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c' }], ['other sandbox', { sandboxId: 'guac-x-y' }],
    ['user outside the sandbox prefix', { userId: '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d' }], ['non-UUID user', { userId: 'u0a0a0a0a0a0a0a0a' }],
  ])('refuses %s', (_, over) => {
    expect(awsProfileGrantBinding(claims(over), record())).toBeUndefined();
  });
});

describe('admission handler (metadata only)', () => {
  function admit(over: { claims?: PreviewTokenV2Claims; record?: AwsTunnelRecord; status?: AwsDesktopStatus | Error; stored?: number | null; now?: number } = {}) {
    const calls = { status: 0, grants: [] as AwsProfileGrant[] };
    const response = handleAwsProfileEditorAdmission({
      record: over.record ?? record(), claims: 'claims' in over ? over.claims : claims(), nowMs: over.now ?? NOW,
      readStatus: async () => { calls.status++; if (over.status instanceof Error) throw over.status; return over.status ?? status(); },
      storeGrant: async (g) => { calls.grants.push(g); return over.stored === undefined ? g.expiresAt : over.stored; },
    });
    return { calls, response };
  }
  it('stores a grant ending 60 min after OS signed it; no restart when the desktop already carries the token', async () => {
    const { calls, response } = admit();
    const res = await response;
    expect([res.status, await res.json(), res.headers.get('cache-control')])
      .toEqual([200, { ok: true, expiresAt: NOW + PROFILE_EDITOR_TTL_MS, requiresRestart: false }, 'no-store']);
    expect(calls.grants).toEqual([grant()]);
  });
  it.each([
    ['booted before the flag', { profileEditorConfigured: false }], ['never given an AI config', { aiConfigured: false, profileEditorConfigured: false }],
  ])('requiresRestart when the desktop spec lacks the token (%s)', async (_, over) => {
    expect(await (await admit({ status: status(over) }).response).json()).toMatchObject({ ok: true, requiresRestart: true });
  });
  it('an older AMI host is refused (409) and nothing is stored', async () => {
    const { calls, response } = admit({ status: status({ profileEditor: undefined, profileEditorConfigured: undefined }) });
    const res = await response;
    expect([res.status, await res.json()]).toEqual([409, { ok: false, error: 'profile_editor_host_unsupported' }]);
    expect(calls.grants).toEqual([]);
  });
  it.each([
    ['no claims', { claims: undefined }], ['stale signature', { now: NOW + 60_001 }], ['future signature', { now: NOW - 60_001 }],
    ['unverified origin', { record: record({ originVerified: false }) }], ['other epoch', { claims: claims({ leaseEpoch: 9 }) }],
  ])('refuses %s before reading the host', async (_, over) => {
    const { calls, response } = admit(over);
    expect((await response).status).toBe(403);
    expect([calls.status, calls.grants.length]).toEqual([0, 0]);
  });
  it('a refused store is 403; an unreachable host is retryable 503 with nothing stored', async () => {
    expect((await admit({ stored: null }).response).status).toBe(403);
    const down = admit({ status: new Error('unreachable') });
    expect((await down.response).status).toBe(503);
    expect(down.calls.grants).toEqual([]);
  });
});

describe('registry grant (tunnel record of this epoch)', () => {
  function registry(start: Partial<AwsTunnelRecord> = {}) {
    const map = new Map<string, unknown>([['tunnel', record(start)]]);
    const storage: TunnelStorage = {
      async get<T>(k: string) { return map.get(k) as T | undefined; },
      async put<T>(k: string, v: T) { map.set(k, structuredClone(v)); },
      async delete(k: string) { return map.delete(k); },
    };
    return { svc: createAwsTunnelService({ api: null, storage, zone: 'origin.example.net', nowMs: () => NOW }), rec: () => map.get('tunnel') as AwsTunnelRecord, map };
  }
  it('stores on the live verified epoch only', async () => {
    const r = registry();
    expect(await r.svc.profileGrant(grant())).toBe(grant().expiresAt);
    expect(r.rec().profileGrant).toEqual(grant());
    for (const over of [{ generation: 2 }, { leaseEpoch: 3 }, { computerId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c' }, { sandboxId: 'guac-x-y' }, { expiresAt: 0 }]) {
      expect(await registry().svc.profileGrant(grant(over))).toBeNull();
    }
    expect(await registry({ originVerified: false }).svc.profileGrant(grant())).toBeNull();
  });
  it('a replay cannot shorten it, a newer request extends it, and another identity cannot take it over', async () => {
    const r = registry();
    await r.svc.profileGrant(grant({ expiresAt: NOW + 2_000 }));
    expect(await r.svc.profileGrant(grant({ expiresAt: NOW + 1_000 }))).toBe(NOW + 2_000);
    expect(await r.svc.profileGrant(grant({ expiresAt: NOW + 3_000 }))).toBe(NOW + 3_000);
    expect(await r.svc.profileGrant(grant({ userId: '0a0a0a0a-0a0a-4a0a-8a0a-ffffffffffff', expiresAt: NOW + 9_000 }))).toBeNull();
    // Another store binding: an older one is refused, a newer one replaces (never merges) the grant.
    expect(await r.svc.profileGrant(grant({ store: 'eu' as never, expiresAt: NOW + 2_500 }))).toBeNull();
    expect(await r.svc.profileGrant(grant({ store: 'eu' as never, expiresAt: NOW + 4_000 }))).toBe(NOW + 4_000);
    expect(r.rec().profileGrant).toEqual(grant({ store: 'eu' as never, expiresAt: NOW + 4_000 }));
  });
  it('a fenced epoch keeps no usable grant', async () => {
    const r = registry();
    await r.svc.profileGrant(grant());
    expect(await r.svc.profileGrant(grant())).toBe(grant().expiresAt);
    r.map.set('fenced_epoch', 2);
    expect(await r.svc.profileGrant(grant())).toBeNull();
    expect(await r.svc.getForBrowser()).toBeNull();
  });
});

describe('the bridge credential: only this epoch\'s active grant, at the current boot nonce', () => {
  it('yields the raw boot nonce and the grant end', () => {
    expect(awsPrivateEditorGrant(record({ profileGrant: grant() }), NOW)).toEqual({ nonce: NONCE, expiresAt: grant().expiresAt });
  });
  it.each([
    ['no grant', record()], ['expired', record({ profileGrant: grant({ expiresAt: NOW }) })],
    ['no boot nonce yet', record({ profileGrant: grant(), aiProxyNonce: undefined })],
    ['unverified origin', record({ profileGrant: grant(), originVerified: false })],
    ['grant from another lease', record({ profileGrant: grant({ leaseEpoch: 1 }) })],
    ['grant from another generation', record({ profileGrant: grant({ generation: 0 }) })],
  ])('none when %s', (_, rec) => {
    expect(awsPrivateEditorGrant(rec, NOW)).toBeNull();
  });
  it('none without a record', () => {
    expect(awsPrivateEditorGrant(null, NOW)).toBeNull();
  });
});

describe('shared helper fed by the AWS grant (GET profile-grant, private sync)', () => {
  const host = `https://aws-8443-${SID}-aws.ezil.work`;
  function bridge(rec: AwsTunnelRecord, req: Request, now = NOW) {
    const forwarded: Request[] = [];
    const response = handleEditorBridgeRequest(req, {
      sandboxId: SID, osUrl: 'https://os-staging.ezil.work', secret: SECRET, nonce: null,
      privateGrant: awsPrivateEditorGrant(rec, now),
      fetch: async (r) => { forwarded.push(r); return Response.json({ ok: true }); }, now: () => now, log: () => {},
    });
    return { response, forwarded };
  }
  const bearer = async (nonce: string) => ({ authorization: `Bearer ${await deriveEditorBridgeToken(SECRET, SID, nonce)}` });
  it('GET answers the grant end with the private boot token only', async () => {
    const admitted = record({ profileGrant: grant() });
    const ok = await bridge(admitted, new Request(`${host}/editor-bridge/v1/profile-grant`, { headers: await bearer(privateEditorNonce(NONCE)) })).response;
    expect([ok.status, await ok.json(), ok.headers.get('cache-control')]).toEqual([200, { expiresAt: grant().expiresAt }, 'no-store']);
    for (const headers of [await bearer(NONCE), { authorization: `Bearer ${await deriveAiProxyToken(SECRET, SID, NONCE)}` }, {}]) {
      expect((await bridge(admitted, new Request(`${host}/editor-bridge/v1/profile-grant`, { headers })).response).status).toBe(404);
    }
    const before = await bridge(record(), new Request(`${host}/editor-bridge/v1/profile-grant`, { headers: await bearer(privateEditorNonce(NONCE)) })).response;
    expect(before.status).toBe(404);
    const rotated = record({ profileGrant: grant(), aiProxyNonce: '44444444-4444-4444-8444-444444444444' });
    expect((await bridge(rotated, new Request(`${host}/editor-bridge/v1/profile-grant`, { headers: await bearer(privateEditorNonce(NONCE)) })).response).status).toBe(404);
  });
  it('sync forwards only the unattended private editor, and nothing without the grant', async () => {
    const admitted = record({ profileGrant: grant() });
    const sync = async (rec: AwsTunnelRecord, ownerId: string, nonce = privateEditorNonce(NONCE)) => bridge(rec, new Request(`${host}/editor-bridge/v1/sync`,
      { method: 'POST', headers: { ...await bearer(nonce), 'content-type': 'application/json' }, body: JSON.stringify({ ownerId }) }));
    const ok = await sync(admitted, 'unattended.agent-1');
    expect((await ok.response).status).toBe(200);
    expect(ok.forwarded.map((r) => new URL(r.url).href)).toEqual(['https://os-staging.ezil.work/api/editor-bridge/v1/sync']);
    const attended = await sync(admitted, 'window-1');
    expect([(await attended.response).status, attended.forwarded.length]).toEqual([403, 0]);
    for (const denied of [await sync(record(), 'unattended.agent-1'), await sync(admitted, 'unattended.agent-1', NONCE)]) {
      expect([(await denied.response).status, denied.forwarded.length]).toEqual([401, 0]);
    }
  });
});
