/**
 * The signed Profile Builder editor request (`computer.start` with `forEditor: true`) end to end on a real Postgres:
 * the real Universe profile-tools route (presenter JWS against pinned keys, the 0030 jti ledger, the auth0-linked
 * account), the real tRPC router and gates, `startComputer` over the real 0035/0036 control rows, and the real
 * editor-bridge sync route for a connected ordinary editor. The real delegated `/api/trpc` route stands in for the
 * EZiL MCP and SDK callers. Stubbed: the start port (routing, billing gate, providers, as in control.pg.test.ts), the
 * EZiL ID token verifier, `readPlacement` (the placement tables are not in the test schema) and the Worker `fetch`,
 * whose calls are what is asserted.
 *
 * Needs a THROWAWAY database (it creates auth.users, ezil_computers, 0030, 0034, 0035, 0036):
 *   DELEGATION_TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres
 */
import { createHash, randomUUID, webcrypto } from 'node:crypto';

import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import superjson from 'superjson';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/server/db/schema';
import type { StartPort } from '@/server/computer-start/start';

import { verifyPreviewTokenV2 } from '../../../../worker/src/hmac';
import { ensureTestSchema } from '../agent-session/pg-test-schema';
import { bodyDigest, PRESENTER_AUDIENCE, PRESENTER_ISSUER, PRESENTER_TYPE, SUBJECT_ISSUER } from './presenter';

const MCP = 'https://connect-staging.ezil.work';
const OS = 'https://os-staging.ezil.work';
const WORKER = 'https://api-desktop-staging.ezil.work';
const SUPABASE = 'https://btgqfmnzycdecmeyqubx.supabase.co';
const CLIENT = 'https://chatgpt.com/oauth/client.json';
const AUDIENCE = 'SyntheticUniverseClient';
const SECRET = 'worker-secret-for-tests-only';
const AGENT = '{"purpose":"universe-profile-agent-v1"}';
const ATTENDED = '{"purpose":"universe-profile-editor-v1"}';

type Placement = { provider: string; store: string; record: Record<string, unknown> };
const h = vi.hoisted(() => ({
    db: undefined as unknown, cookieUser: null as { id: string } | null, port: undefined as unknown,
    placement: undefined as unknown as (db: unknown, computerId: string, owner?: string) => Promise<Placement>,
    provider: undefined as unknown as () => Promise<string | null>,
    advanceImage: vi.fn<typeof import('@/server/lib/compute/aws-auto-update').advanceStagingImageJob>(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/env', () => ({ env: {} }));
vi.mock('@/server/db', () => ({ get db() { return h.db; } }));
vi.mock('@/utils/supabase/server', () => ({
    createClient: async () => ({ auth: { getUser: async () => ({ data: { user: h.cookieUser }, error: null }) } }),
}));
vi.mock('@/server/computer-start/port', () => ({ startPort: () => h.port }));
vi.mock('@/server/lib/compute/aws-auto-update', async (original) => ({
    ...await original<typeof import('@/server/lib/compute/aws-auto-update')>(),
    advanceStagingImageJob: h.advanceImage,
}));
vi.mock('@/server/auth/auth0', async (original) => ({
    ...await original<typeof import('@/server/auth/auth0')>(),
    // Stands in for EZiL ID's RS256 check: a token names its subject, for Universe's client only.
    verifyRetainedIdTokenForAudience: async (token: string, audience: string) => {
        if (audience !== AUDIENCE || !token.startsWith('id-token:')) throw new Error('invalid');
        return { subject: token.slice('id-token:'.length), expiresAt: Date.now() + 600_000, verifiedEmail: null };
    },
}));
vi.mock('@/server/lib/compute/placement', async (original) => ({
    ...await original<typeof import('@/server/lib/compute/placement')>(),
    readPlacement: (db: unknown, computerId: string, owner?: string) => h.placement(db, computerId, owner),
    readPlacementProvider: () => h.provider(),
}));

const URL_ = process.env.DELEGATION_TEST_DATABASE_URL;
const compact = (id: string) => id.replace(/-/g, '').toLowerCase().slice(0, 16);
const sandboxOf = (userId: string, computerId: string) => `guac-${compact(userId)}-${compact(computerId)}`;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function signJws(key: webcrypto.CryptoKey, header: unknown, claims: unknown) {
    const input = `${b64(header)}.${b64(claims)}`;
    const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
    return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

describe.skipIf(!URL_)('signed Profile Builder editor request on Postgres', () => {
    let client: ReturnType<typeof postgres>;
    let presenter: { kid: string; privateKey: webcrypto.CryptoKey };
    let mcp: { kid: string; privateKey: webcrypto.CryptoKey };
    let profileTools: (req: Request) => Promise<Response>;
    let trpcPost: (req: Request) => Promise<Response>;
    let syncRoute: (req: Request) => Promise<Response>;
    let signEditorSync: typeof import('../agent-session/sync-route').signEditorSync;
    let PlacementOwnerError: typeof import('@/server/lib/compute/placement').PlacementOwnerError;
    const alice = randomUUID();
    const bob = randomUUID();
    const aliceSub = `auth0|alice-${randomUUID()}`;
    const bobSub = `auth0|bob-${randomUUID()}`;
    const ids = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID() };
    let env: Record<string, string> = {};

    // The fake start port and the Worker, recording one ordered trace.
    const calls: string[] = [];
    const admissions: { url: string; body: string; auth: string | null }[] = [];
    const port = { kind: 'cloudflare' as 'cloudflare' | 'aws-ec2', provider: 'cloudflare', generation: 0, leaseEpoch: 0, state: 'STOPPED',
        boot: 'running' as 'running' | 'starting' | 'stale', onBoot: undefined as undefined | (() => Promise<void>) };
    const replies: (() => Response)[] = [];
    const resetPort = () => {
        Object.assign(port, { kind: 'cloudflare', provider: 'cloudflare', generation: 0, leaseEpoch: 0, state: 'STOPPED', boot: 'running', onBoot: undefined });
        calls.length = 0;
        admissions.length = 0;
        replies.length = 0;
        h.placement = async (_db, computerId, owner) => ({ provider: port.provider, store: '', record: {
            computerId, ownerUserId: owner, provider: port.provider, generation: port.generation, leaseEpoch: port.leaseEpoch, state: port.state } });
        h.provider = async () => port.provider;
    };
    /** An AWS computer whose boot replaces its epoch: only the post-boot placement can be admitted. */
    const aws = () => Object.assign(port, { kind: 'aws-ec2', provider: 'aws-ec2', generation: 2, leaseEpoch: 3, state: 'STOPPED', boot: 'running',
        onBoot: async () => { Object.assign(port, { generation: 3, leaseEpoch: 4, state: 'RUNNING' }); } });
    h.port = {
        route: async (pin: boolean) => {
            calls.push(`route:${pin}`);
            return { kind: port.kind, instanceType: port.kind === 'aws-ec2' ? 'm7i.large' : null, moving: false };
        },
        gate: async () => { calls.push('gate'); return { allowed: true }; },
        boot: async () => {
            calls.push('boot');
            await port.onBoot?.();
            return port.boot === 'stale' ? { state: 'failed', reason: 'computer_rebase_required' } : { state: port.boot };
        },
    } satisfies StartPort;
    const worker = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push('worker');
        admissions.push({ url: String(url), body: String(init?.body), auth: new Headers(init?.headers).get('x-ezil-auth') });
        return replies.shift()?.() ?? Response.json({ ok: true, expiresAt: Date.now() + 3_600_000, requiresRestart: false });
    });

    /** One Universe op, presented for `sub` exactly as Universe staging signs it. */
    const tool = async (op: string, input: unknown, key: string | null, sub = aliceSub) => {
        const body = JSON.stringify({ op, input });
        const now = Math.floor(Date.now() / 1000);
        const jws = await signJws(presenter.privateKey, { alg: 'ES256', typ: PRESENTER_TYPE, kid: presenter.kid }, {
            iss: PRESENTER_ISSUER, aud: PRESENTER_AUDIENCE, iat: now - 1, exp: now + 30, jti: randomUUID(), op,
            body_sha256: bodyDigest(new TextEncoder().encode(body)), idk: key, idp_iss: SUBJECT_ISSUER, sub, subject_token: `id-token:${sub}`,
        });
        const response = await profileTools(new Request(new URL('/api/first-party/universe/profile-tools/v1', OS), {
            method: 'POST', body,
            headers: { 'content-type': 'application/json', authorization: `EZiL-Universe-Presenter ${jws}`, ...(key ? { 'idempotency-key': key } : {}) },
        }));
        return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    /** `computer.start` as the EZiL MCP calls it (delegated), or as the person's own session (cookie, as the SDK does). */
    const trpcStart = async (input: unknown, as: 'mcp' | 'cookie') => {
        const body = JSON.stringify({ json: input });
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (as === 'mcp') {
            const now = Math.floor(Date.now() / 1000);
            headers.authorization = `EZiL-Delegation ${await signJws(mcp.privateKey, { alg: 'ES256', typ: 'ezil-delegation+jwt', kid: mcp.kid }, {
                iss: MCP, aud: OS, sub: alice, idp_iss: `${SUPABASE}/auth/v1`, client_id: CLIENT, scope: 'ezil:computers:start', proc: 'computer.start',
                inp: createHash('sha256').update(body, 'utf8').digest('base64url'), jti: randomUUID(), iat: now, exp: now + 60,
            })}`;
        } else {
            h.cookieUser = { id: alice };
        }
        const response = await trpcPost(new Request(new URL('/api/trpc/computer.start', OS), { method: 'POST', headers, body }));
        const json = await response.json();
        return json.result ? { data: superjson.deserialize(json.result.data) as Record<string, unknown> } : { code: json.error?.json?.data?.code as string };
    };
    /** A live ordinary editor on the computer, through the real sync route (protocol 1: connected, no attested catalog). */
    const connectEditor = async (computerId: string) => {
        const raw = JSON.stringify({ protocol: 1, seq: 1, ownerId: `w-${randomUUID()}`, epoch: 0, sessions: [] });
        const ts = String(Math.floor(Date.now() / 1000));
        const sandbox = sandboxOf(alice, computerId);
        const response = await syncRoute(new Request(new URL('/api/editor-bridge/v1/sync', OS), {
            method: 'POST', body: raw,
            headers: { 'content-type': 'application/json', 'x-ezil-sandbox': sandbox, 'x-ezil-timestamp': ts,
                'x-ezil-signature': signEditorSync(SECRET, ts, sandbox, new TextEncoder().encode(raw)) },
        }));
        expect(response.status).toBe(200);
    };
    const disconnectEditor = (computerId: string) =>
        client`UPDATE public.ezil_editor_bridge_owner SET lease_until = now() - interval '1 second' WHERE computer_id = ${computerId}::uuid`;
    const rowsFor = (key: string) => client`SELECT client_id, input_digest, status, reason FROM public.ezil_control_operations
        WHERE user_id IN (${alice}::uuid, ${bob}::uuid) AND idempotency_key = ${key}`;
    const workerBodies = () => admissions.map(({ body }) => body);

    beforeAll(async () => {
        client = postgres(URL_!, { max: 8, prepare: false, onnotice: () => {} });
        h.db = drizzle(client, { schema });
        await ensureTestSchema(client);
        await client`INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data) VALUES
            (${alice}::uuid, 'a@example.com', now(), jsonb_build_object('auth0_sub', ${aliceSub}::text)),
            (${bob}::uuid, 'b@example.com', now(), jsonb_build_object('auth0_sub', ${bobSub}::text))`;
        // a1 is alice's default (lowest slot, never opened); a2 is hers but not the default.
        await client`INSERT INTO public.ezil_computers (id, user_id, name, slot) VALUES
            (${ids.a1}::uuid, ${alice}::uuid, 'A1', 1), (${ids.a2}::uuid, ${alice}::uuid, 'A2', 2), (${ids.b1}::uuid, ${bob}::uuid, 'B1', 1)`;
        const pair = async (kid: string) => {
            const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
            const { x, y } = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
            return { kid, privateKey: keys.privateKey, jwk: { kty: 'EC', crv: 'P-256', x, y, kid } };
        };
        const universe = await pair('universe-test');
        const connect = await pair('mcp-test');
        presenter = universe;
        mcp = connect;
        env = {
            NEXT_PUBLIC_SUPABASE_URL: SUPABASE, EZIL_DELEGATION_ISSUER: MCP, EZIL_DELEGATION_AUDIENCE: OS, EZIL_DELEGATION_CLIENT_IDS: CLIENT,
            EZIL_DELEGATION_PUBLIC_JWKS: JSON.stringify({ keys: [connect.jwk] }),
            EZIL_EDITOR_BRIDGE: 'enabled', EZIL_DELEGATED_EDITOR_SESSIONS: 'enabled', EZIL_EDITOR_BRIDGE_CONTROLS: 'enabled',
            EZIL_UNIVERSE_PROFILE_TOOLS: 'enabled', EZIL_UNIVERSE_PRESENTER_JWKS: JSON.stringify({ keys: [universe.jwk] }),
            EZIL_UNIVERSE_ID_TOKEN_AUDIENCE: AUDIENCE, CLOUDFLARE_GUACAMOLE_WORKER_URL: WORKER, CLOUDFLARE_GUACAMOLE_HMAC_SECRET: SECRET,
        };
        profileTools = (await import('@/app/api/first-party/universe/profile-tools/v1/route')).POST;
        trpcPost = (await import('@/app/api/trpc/[trpc]/route')).POST as (req: Request) => Promise<Response>;
        syncRoute = (await import('@/app/api/editor-bridge/v1/sync/route')).POST;
        ({ signEditorSync } = await import('../agent-session/sync-route'));
        ({ PlacementOwnerError } = await import('@/server/lib/compute/placement'));
    }, 60_000);

    beforeEach(() => {
        for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
        resetPort();
        worker.mockClear();
        h.advanceImage.mockReset();
        vi.stubGlobal('fetch', worker);
        vi.spyOn(console, 'info').mockImplementation(() => {});
    });
    afterEach(async () => {
        h.cookieUser = null;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await disconnectEditor(ids.a1);
    });
    afterAll(async () => { await client?.end(); });

    it('asks the Worker for the private workbench after billing and the pin, signed for the exact placement, once per key', async () => {
        port.generation = 1;
        const key = randomUUID();
        const first = await tool('computer.start', { computerId: ids.a1, forEditor: true }, key);
        expect(first).toEqual({ status: 200, body: { computerId: ids.a1, status: 'running', reason: null, editorAdmission: 'admitted' } });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
        const path = `/sandbox/${sandboxOf(alice, ids.a1)}/profile-editor-admission`;
        expect(admissions).toEqual([{ url: WORKER + path, body: AGENT, auth: expect.any(String) }]);
        expect(await verifyPreviewTokenV2(admissions[0]!.auth, SECRET, { method: 'POST', path, body: AGENT })).toMatchObject({
            ok: true, claims: { userId: alice, computerId: ids.a1, sandboxId: sandboxOf(alice, ids.a1), provider: 'cloudflare', store: '', generation: 1, leaseEpoch: 0 } });
        // The flag is part of what the key recorded, under Universe's client slot.
        expect(await rowsFor(key)).toEqual([{ client_id: PRESENTER_ISSUER, input_digest: digest({ computerId: ids.a1, forEditor: true }), status: 'running', reason: null }]);

        calls.length = 0;
        expect(await tool('computer.start', { computerId: ids.a1, forEditor: true }, key)).toEqual(first);
        expect(await tool('computer.start', { computerId: ids.a1 }, key)).toEqual({ status: 409, body: { error: { code: 'idempotency_conflict', retryable: false } } });
        expect(calls).toEqual([]);
        expect(admissions).toHaveLength(1);
    });

    it('a connected ordinary editor proves no private grant: an explicit request still asks the Worker; the attended start keeps its path', async () => {
        await connectEditor(ids.a1);
        expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'connected', ready: false });

        expect((await tool('computer.start', { computerId: ids.a1 }, randomUUID())).body).toMatchObject({ status: 'running', reason: null });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'boot']);
        calls.length = 0;
        const renewal = randomUUID();
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, renewal)).body).toMatchObject({ status: 'running', reason: null });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
        expect(workerBodies()).toEqual([AGENT]);

        // With no editor, the attended start keeps asking for its own (old) purpose; a plain key keeps its old digest.
        await disconnectEditor(ids.a1);
        const plain = randomUUID();
        await tool('computer.start', { computerId: ids.a1 }, plain);
        expect(workerBodies()).toEqual([AGENT, ATTENDED]);
        expect((await rowsFor(plain))[0]).toMatchObject({ input_digest: digest({ computerId: ids.a1 }) });
    });

    it('owner, default-computer and placement-owner fences refuse before any Worker call or boot', async () => {
        expect(await tool('computer.start', { computerId: ids.b1, forEditor: true }, randomUUID()))
            .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
        expect(await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID(), bobSub))
            .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
        expect(calls).toEqual([]);

        expect((await tool('computer.start', { computerId: ids.a2, forEditor: true }, randomUUID())).body)
            .toMatchObject({ status: 'failed', reason: 'editor_default_computer_required' });
        h.placement = async (_db, computerId) => { throw new PlacementOwnerError(computerId); };
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body)
            .toMatchObject({ status: 'failed', reason: 'editor_admission_unavailable' });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'route:false', 'gate', 'route:true']);
        expect(worker).not.toHaveBeenCalled();
    });

    it('AWS: admitted only after the boot, on the epoch the boot produced; until then pending, never admitted', async () => {
        aws();
        let during: unknown;
        const key = randomUUID();
        port.onBoot = async () => {
            during = (await rowsFor(key))[0];
            Object.assign(port, { generation: 3, leaseEpoch: 4, state: 'RUNNING' });
        };
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, key)).body)
            .toEqual({ computerId: ids.a1, status: 'running', reason: null, editorAdmission: 'admitted' });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'boot', 'worker']);
        // A process lost mid-boot leaves this row: pending, never admitted.
        expect(during).toMatchObject({ status: 'starting', reason: 'editor_admission_pending' });
        const path = `/sandbox/${sandboxOf(alice, ids.a1)}/profile-editor-admission`;
        expect(admissions.map(({ url, body }) => [url, body])).toEqual([[WORKER + path, AGENT]]);
        expect(await verifyPreviewTokenV2(admissions[0]!.auth, SECRET, { method: 'POST', path, body: AGENT })).toMatchObject({
            ok: true, claims: { userId: alice, computerId: ids.a1, provider: 'aws-ec2', store: '', generation: 3, leaseEpoch: 4 } });

        // Still booting: pending with no Worker call. A tunnel epoch not yet live (502): pending.
        aws();
        port.boot = 'starting';
        port.onBoot = undefined;
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body)
            .toMatchObject({ status: 'starting', reason: 'editor_admission_pending', editorAdmission: 'pending' });
        aws();
        replies.push(() => Response.json({ ok: false, error: 'aws_origin_unavailable' }, { status: 502 }));
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body)
            .toMatchObject({ status: 'starting', reason: 'editor_admission_pending', editorAdmission: 'pending' });
        expect(admissions).toHaveLength(2);

        // A placement read that fails after the boot: the computer runs, its editor is not admitted.
        aws();
        port.onBoot = async () => { h.placement = async (_db, computerId) => { throw new PlacementOwnerError(computerId); }; };
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body)
            .toMatchObject({ status: 'running', reason: 'editor_admission_unavailable', editorAdmission: 'none' });
        expect(admissions).toHaveLength(2);
    });

    it('AWS on an old image: only the explicit answer says so; the computer runs, and generic starts keep their receipt and dispatch', async () => {
        aws();
        replies.push(() => Response.json({ ok: false, error: 'profile_editor_host_unsupported' }, { status: 409 }));
        const key = randomUUID();
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, key)).body).toEqual({
            computerId: ids.a1, status: 'running', reason: 'editor_host_unsupported', editorAdmission: 'none',
            nextAction: { kind: 'await_computer_update', guidance: expect.any(String) } });
        expect(await tool('computer.start', { computerId: ids.a1, forEditor: true }, key)).toMatchObject({ body: { reason: 'editor_host_unsupported' } });
        expect(admissions).toHaveLength(1);

        // The attended presenter start and the EZiL MCP start: their old answers and digests, no AWS private admission.
        calls.length = 0;
        const plain = randomUUID();
        aws();
        await connectEditor(ids.a1);
        expect((await tool('computer.start', { computerId: ids.a1 }, plain)).body).toEqual({ computerId: ids.a1, status: 'running', reason: null });
        aws();
        await disconnectEditor(ids.a1);
        expect((await tool('computer.start', { computerId: ids.a1 }, randomUUID())).body)
            .toEqual({ computerId: ids.a1, status: 'running', reason: 'aws_static_editor_targets_only' });
        aws();
        const mcpKey = randomUUID();
        expect((await trpcStart({ computerId: ids.a1, idempotencyKey: mcpKey }, 'mcp')).data).toMatchObject({ status: 'running', reason: null });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'boot', 'route:false', 'gate', 'route:true', 'boot', 'route:false', 'gate', 'route:true', 'boot']);
        expect(admissions).toHaveLength(1);
        expect((await rowsFor(plain))[0]).toMatchObject({ input_digest: digest({ computerId: ids.a1 }) });
        expect((await rowsFor(mcpKey))[0]).toMatchObject({ client_id: CLIENT, input_digest: digest({ computerId: ids.a1 }) });
    });

    it('a signed first AWS boot reaches private admission on paced fresh-key attempts', async () => {
        const input = { computerId: ids.a1, forEditor: true };
        const first = randomUUID();
        aws();
        port.boot = 'starting';
        port.onBoot = undefined;
        expect((await tool('computer.start', input, first)).body)
            .toMatchObject({ status: 'starting', reason: 'editor_admission_pending', editorAdmission: 'pending' });
        expect(admissions).toHaveLength(0);
        const second = randomUUID();
        aws();
        replies.push(() => Response.json({ error: 'aws_origin_unavailable' }, { status: 502 }));
        expect((await tool('computer.start', input, second)).body)
            .toMatchObject({ status: 'starting', reason: 'editor_admission_pending', editorAdmission: 'pending' });
        const final = randomUUID();
        port.onBoot = undefined;
        expect((await tool('computer.start', input, final)).body)
            .toMatchObject({ status: 'running', reason: null, editorAdmission: 'admitted' });
        expect(calls.filter(c => c === 'boot')).toHaveLength(3);
        expect(admissions).toHaveLength(2);
        const path = '/sandbox/' + sandboxOf(alice, ids.a1) + '/profile-editor-admission';
        const receipt = admissions.at(-1)!;
        expect(await verifyPreviewTokenV2(receipt.auth, SECRET, { method: 'POST', path, body: AGENT })).toMatchObject({
            ok: true, claims: { userId: alice, computerId: ids.a1, provider: 'aws-ec2', generation: 3, leaseEpoch: 4 },
        });
        expect((await rowsFor(first))[0]?.status).toBe('starting');
        expect((await rowsFor(second))[0]?.status).toBe('starting');
        expect((await rowsFor(final))[0]?.status).toBe('running');
    });

    it.each(['admitted', 'host_unsupported', 'old_guest', 'ordinary'] as const)(
        'resumes a signed start and its original AWS image job after the request ends: %s', async outcome => {
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        vi.stubEnv('EZIL_AWS_ENROLL_URL', OS + '/api/compute/aws/enroll');
        const { reconcileProfileImageStarts } = await import('@/server/computer-start/profile-image-start');
        aws();
        port.boot = 'stale';
        port.onBoot = undefined;
        const forEditor = outcome !== 'ordinary';
        const key = randomUUID();
        const jobId = randomUUID();
        let healthy = false;
        let firstDispatches = 0;
        h.advanceImage.mockImplementation(async (_db, computerId, ownerId, _allowStart, tracking) => {
            expect([computerId, ownerId]).toEqual([ids.a1, alice]);
            if (tracking?.expectedJobId === undefined) {
                firstDispatches++;
                await tracking?.bindJob?.(jobId);
            } else {
                expect(tracking.expectedJobId).toBe(jobId);
            }
            return { status: healthy ? 200 : 202,
                body: { schemaVersion: 1, computerId, jobId, phase: healthy ? 'succeeded' : 'verifying', eligible: healthy, failureCode: null } };
        });
        const input = forEditor ? { computerId: ids.a1, forEditor: true } : { computerId: ids.a1 };
        const replay = () => tool('computer.start', input, key);
        const tick = async () => {
            // Move this one synthetic control past any retry delay without affecting another owner's work.
            await client`UPDATE public.ezil_control_operations SET updated_at = now() - interval '2 minutes', not_before = NULL
                WHERE user_id = ${alice}::uuid AND idempotency_key = ${key}`;
            await reconcileProfileImageStarts(h.db as never);
        };

        const initial = await replay();
        expect(initial.body).toMatchObject({ status: 'starting', reason: 'computer_updating', ...(forEditor ? { editorAdmission: 'pending' } : {}) });
        expect(admissions).toHaveLength(0);
        expect((await replay()).body).toEqual(initial.body);
        expect(firstDispatches).toBe(1);

        // The request and its closures are gone. Only the persisted operation and image job reach this tick.
        healthy = true;
        Object.assign(port, { state: 'RUNNING', generation: 7, leaseEpoch: 11 });
        if (forEditor) {
            replies.push(() => Response.json({ error: 'aws_origin_unavailable' }, { status: 502 }));
            await tick();
            expect((await replay()).body).toMatchObject({ status: 'starting', editorAdmission: 'pending' });
            expect(admissions).toHaveLength(1);
        }
        if (outcome === 'old_guest') {
            replies.push(() => Response.json({ ok: true, expiresAt: Date.now() + 3_600_000, requiresRestart: true }));
        }
        if (outcome === 'host_unsupported') {
            replies.push(() => Response.json({ error: 'profile_editor_host_unsupported' }, { status: 409 }));
        }
        await tick();
        const completed = await replay();
        const expected = {
            admitted: { reason: null, editorAdmission: 'admitted' },
            host_unsupported: { reason: 'editor_host_unsupported', editorAdmission: 'none' },
            old_guest: { reason: 'editor_runtime_upgrade_pending', editorAdmission: 'pending', nextAction: { kind: 'await_fresh_start' } },
            ordinary: {},
        };
        expect(completed.body).toMatchObject({ status: 'running', ...expected[outcome] });
        expect((await rowsFor(key))).toHaveLength(1);
        expect(calls.filter(call => call === 'boot')).toHaveLength(1);
        expect(firstDispatches).toBe(1);
        expect(admissions).toHaveLength(forEditor ? 2 : 0);
        const path = '/sandbox/' + sandboxOf(alice, ids.a1) + '/profile-editor-admission';
        for (const admission of admissions) {
            expect(admission).toMatchObject({ url: WORKER + path, body: AGENT });
            expect(await verifyPreviewTokenV2(admission.auth, SECRET, { method: 'POST', path, body: AGENT })).toMatchObject({
                ok: true, claims: { userId: alice, computerId: ids.a1, provider: 'aws-ec2', generation: 7, leaseEpoch: 11, store: '' },
            });
        }
        await tick();
        expect((await replay()).body).toEqual(completed.body);
        expect(admissions).toHaveLength(forEditor ? 2 : 0);
    });

    it('a running pre-upgrade Cloudflare boot: the explicit request is pending and boots nothing; a later new-key request admits it cold', async () => {
        port.state = 'RUNNING';
        replies.push(() => Response.json({ ok: true, expiresAt: Date.now() + 3_600_000, requiresRestart: true }));
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body).toEqual({
            computerId: ids.a1, status: 'failed', reason: 'editor_runtime_upgrade_pending', editorAdmission: 'pending',
            nextAction: { kind: 'await_fresh_start', guidance: expect.any(String) } });
        // Metadata only: routing, the allowance read, the pin and the admission. Nothing woken, booted, restarted or metered.
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker']);

        // The attended path keeps its owner action for the same Worker answer.
        calls.length = 0;
        replies.push(() => Response.json({ ok: true, expiresAt: Date.now() + 3_600_000, requiresRestart: true }));
        expect((await tool('computer.start', { computerId: ids.a1 }, randomUUID())).body).toMatchObject({
            status: 'failed', reason: 'editor_owner_restart_required', nextAction: { kind: 'owner_stop_then_start' } });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker']);

        // Once the idle flush stopped it, the next explicit attempt (a new key) is admitted before its cold boot.
        calls.length = 0;
        port.state = 'STOPPED';
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body)
            .toMatchObject({ status: 'running', reason: null, editorAdmission: 'admitted' });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
    });

    it('MCP and SDK callers cannot carry the flag, and their default start never asks for an editor', async () => {
        for (const as of ['mcp', 'cookie'] as const) {
            const key = randomUUID();
            expect(await trpcStart({ computerId: ids.a1, idempotencyKey: key, forEditor: true }, as)).toEqual({ code: 'BAD_REQUEST' });
            expect(await rowsFor(key)).toEqual([]);
        }
        expect(calls).toEqual([]);
        expect((await trpcStart({ computerId: ids.a1, idempotencyKey: randomUUID() }, 'mcp')).data).toMatchObject({ status: 'running' });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'boot']);

        // Below the router: a flag without the presenter's admission is refused before any row, never dropped.
        const { startComputer } = await import('@/server/computer-start/start');
        const direct = randomUUID();
        await expect(startComputer(h.db as never, h.port as StartPort, { userId: alice, clientId: CLIENT },
            { computerId: ids.a1, idempotencyKey: direct, forEditor: true })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(await rowsFor(direct)).toEqual([]);

        // Universe's own op accepts exactly `forEditor: true`.
        for (const forEditor of [false, 'true', 1]) {
            expect(await tool('computer.start', { computerId: ids.a1, forEditor }, randomUUID()))
                .toEqual({ status: 400, body: { error: { code: 'invalid_input', retryable: false } } });
        }
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'boot']);
        expect(worker).not.toHaveBeenCalled();
    });
});
