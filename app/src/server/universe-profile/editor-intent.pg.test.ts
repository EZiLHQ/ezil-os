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
import { CLOUDFLARE_WAKE_DISPATCHED } from '../agent-session/control-store';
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
type Fn<T extends (...args: never[]) => unknown> = T | undefined;
const h = vi.hoisted(() => ({
    db: undefined as unknown, cookieUser: null as { id: string } | null, port: undefined as unknown,
    placement: undefined as unknown as (db: unknown, computerId: string, owner?: string) => Promise<Placement>,
    provider: undefined as unknown as () => Promise<string | null>,
    advanceImage: vi.fn<typeof import('@/server/lib/compute/aws-auto-update').advanceStagingImageJob>(),
    /** Calls of the SSR cookie client: a profile op must never make one. */
    ssrClients: 0,
    // The AI credential's I/O, replaced only by the AI credential cases below (undefined: the real function).
    mint: undefined as Fn<typeof import('@/server/auth/linked-session').mintLinkedAccessToken>,
    enroll: undefined as Fn<typeof import('@/server/auth/ai-enrollment').enrollAiMember>,
    enrollConfigured: undefined as Fn<typeof import('@/server/auth/ai-enrollment').aiEnrollmentConfigured>,
    enqueueFree: undefined as Fn<typeof import('@/server/billing/ai-balance').enqueueFreeAiCreditsFor>,
    includedModels: undefined as Fn<typeof import('@/server/billing/v3/ai-models').aiIncludedModelsFor>,
    creditsPending: undefined as Fn<typeof import('@/server/billing/ai-credits-pending').aiCreditsPendingFor>,
    /** The email EZiL ID verified for a subject's ID token (none unless a case says so). */
    emailFor: undefined as undefined | ((subject: string) => string | null),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/env', () => ({ env: {} }));
vi.mock('@/server/db', () => ({ get db() { return h.db; } }));
vi.mock('@/utils/supabase/server', () => ({
    createClient: async () => {
        h.ssrClients += 1;
        return { auth: { getUser: async () => ({ data: { user: h.cookieUser }, error: null }) } };
    },
}));
vi.mock('@/server/auth/linked-session', async (original) => {
    const actual = await original<typeof import('@/server/auth/linked-session')>();
    return { ...actual, mintLinkedAccessToken: ((...args) => (h.mint ?? actual.mintLinkedAccessToken)(...args)) as typeof actual.mintLinkedAccessToken };
});
vi.mock('@/server/auth/ai-enrollment', async (original) => {
    const actual = await original<typeof import('@/server/auth/ai-enrollment')>();
    return { ...actual,
        enrollAiMember: ((...args) => (h.enroll ?? actual.enrollAiMember)(...args)) as typeof actual.enrollAiMember,
        aiEnrollmentConfigured: () => (h.enrollConfigured ?? actual.aiEnrollmentConfigured)() };
});
vi.mock('@/server/billing/ai-balance', async (original) => {
    const actual = await original<typeof import('@/server/billing/ai-balance')>();
    return { ...actual, enqueueFreeAiCreditsFor: ((...args) => (h.enqueueFree ?? actual.enqueueFreeAiCreditsFor)(...args)) as typeof actual.enqueueFreeAiCreditsFor };
});
vi.mock('@/server/billing/v3/ai-models', async (original) => {
    const actual = await original<typeof import('@/server/billing/v3/ai-models')>();
    return { ...actual, aiIncludedModelsFor: ((...args) => (h.includedModels ?? actual.aiIncludedModelsFor)(...args)) as typeof actual.aiIncludedModelsFor };
});
vi.mock('@/server/billing/ai-credits-pending', async (original) => {
    const actual = await original<typeof import('@/server/billing/ai-credits-pending')>();
    return { ...actual, aiCreditsPendingFor: ((...args) => (h.creditsPending ?? actual.aiCreditsPendingFor)(...args)) as typeof actual.aiCreditsPendingFor };
});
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
        const subject = token.slice('id-token:'.length);
        return { subject, expiresAt: Date.now() + 600_000, verifiedEmail: h.emailFor?.(subject) ?? null };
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
        const json = await response.json() as Record<string, unknown>;
        // OS's answer time differs per call (a replay too): checked here, then left out of each exact comparison.
        if (Object.hasOwn(json, 'statusAt')) {
            expect(new Date(String(json.statusAt)).toISOString()).toBe(json.statusAt);
            delete json.statusAt;
        }
        return { status: response.status, body: json };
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
    const connectEditor = async (computerId: string, sessions: Record<string, unknown>[] = []) => {
        const raw = JSON.stringify({ protocol: 1, seq: 1, ownerId: `w-${randomUUID()}`, epoch: 0, sessions });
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
            // No Supabase keys: the profile AI credential is unconfigured, so every case above it does no extra I/O.
            NEXT_PUBLIC_SUPABASE_ANON_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '',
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
        const key = randomUUID();
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, key)).body).toEqual({
            computerId: ids.a1, status: 'starting', reason: 'editor_runtime_upgrade_pending', editorAdmission: 'pending',
            nextAction: { kind: 'await_fresh_start', guidance: expect.any(String) } });
        // Metadata only: routing, the allowance read, the pin and the admission. Nothing woken, booted, restarted or metered.
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker']);
        // The pending row is inert: the cold-start sweep and its observer select only `cloudflare_wake_dispatched` rows.
        // (The sweep itself is global, so running it here would claim other suites' rows in the shared database.)
        const [row] = await rowsFor(key);
        expect(row).toEqual({ client_id: PRESENTER_ISSUER, input_digest: digest({ computerId: ids.a1, forEditor: true }),
            status: 'starting', reason: 'editor_runtime_upgrade_pending' });
        expect(row!.reason).not.toBe(CLOUDFLARE_WAKE_DISPATCHED);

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

    it('Cloudflare: an admitted wake still in flight answers starting AND admitted, with its internal reason masked, so no new key re-dispatches it', async () => {
        // The wake reports starting: the settled observation keeps the dispatched row.
        port.boot = 'starting';
        const key = randomUUID();
        const first = await tool('computer.start', { computerId: ids.a1, forEditor: true }, key);
        expect(first).toEqual({ status: 200, body: { computerId: ids.a1, status: 'starting', reason: null, editorAdmission: 'admitted' } });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
        expect(await rowsFor(key)).toEqual([{ client_id: PRESENTER_ISSUER, input_digest: digest({ computerId: ids.a1, forEditor: true }),
            status: 'starting', reason: CLOUDFLARE_WAKE_DISPATCHED }]);
        calls.length = 0;
        expect(await tool('computer.start', { computerId: ids.a1, forEditor: true }, key)).toEqual(first);
        expect(calls).toEqual([]);

        // A wake slower than the 2 s early window: the accepted row answers, admitted; the same key later replays it settled.
        calls.length = 0;
        port.boot = 'running';
        let release!: () => void;
        port.onBoot = () => new Promise<void>(resolve => { release = resolve; });
        const slowKey = randomUUID();
        expect(await tool('computer.start', { computerId: ids.a1, forEditor: true }, slowKey)).toEqual({ status: 200,
            body: { computerId: ids.a1, status: 'starting', reason: null, editorAdmission: 'admitted' } });
        expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
        release();
        await vi.waitFor(async () => expect(await rowsFor(slowKey)).toMatchObject([{ status: 'running', reason: null }]));
        expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, slowKey)).body)
            .toEqual({ computerId: ids.a1, status: 'running', reason: null, editorAdmission: 'admitted' });
        expect(admissions).toHaveLength(2);
    }, 15_000);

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

    describe('the builder\'s own AI credential while Profile Builder drives the editor', () => {
        type Push = { url: string; raw: string; body: Record<string, unknown>; signature: string | null };
        const pushes: Push[] = [];
        const minted: string[] = [];
        const responses: { op: string; setCookie: string | null; text: string }[] = [];
        const lines: string[] = [];
        let onPush: undefined | (() => Promise<void>);
        let unhookedTools: typeof profileTools;
        let ai: typeof import('./ai-credential');
        let mintAiCredentialSignature: typeof import('@/server/lib/ai-credential').mintAiCredentialSignature;
        const quiet = () => new Promise(resolve => setTimeout(resolve, 150));
        const unsigned = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.unsigned-${randomUUID()}`;
        /** One open chat on a1 from a connected ordinary editor; its OS session id. */
        const openSession = async () => {
            const resource = `vscode-chat-session://local/${randomUUID()}`;
            await connectEditor(ids.a1, [{ resource, title: 'Chat 1', open: true, status: 'idle' }]);
            const [row] = await client`SELECT id::text AS id FROM public.ezil_agent_sessions WHERE computer_id = ${ids.a1}::uuid AND resource = ${resource} AND present`;
            return String(row!.id);
        };

        beforeAll(async () => {
            ai = await import('./ai-credential');
            ({ mintAiCredentialSignature } = await import('@/server/lib/ai-credential'));
        });
        beforeEach(async () => {
            vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key-for-tests');
            vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key-for-tests');
            ai.resetProfileAiCredentialForTests();
            await client`UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data - 'ezil_role' WHERE id IN (${alice}::uuid, ${bob}::uuid)`;
            pushes.length = 0;
            minted.length = 0;
            responses.length = 0;
            lines.length = 0;
            onPush = undefined;
            h.ssrClients = 0;
            h.mint = vi.fn(async (account) => {
                const token = unsigned({ sub: account.userId, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600,
                    app_metadata: { ezil_role: 'creator', auth0_sub: account.sub } });
                minted.push(token);
                return { accessToken: token, revoked: true };
            });
            // What the guarded SQL does on success: the member's role in its app metadata.
            h.enroll = vi.fn(async (userId: string) => {
                await client`UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data || '{"ezil_role":"creator"}'::jsonb WHERE id = ${userId}::uuid`;
                return { ok: true as const };
            });
            h.enrollConfigured = vi.fn(() => true);
            h.enqueueFree = vi.fn(async () => undefined);
            h.includedModels = vi.fn(async () => ['gemini-3.8-flash']);
            h.creditsPending = vi.fn(async () => false);
            // Both builders' EZiL ID tokens carry their verified email, as Universe's openid email sign-in does.
            h.emailFor = (subject) => (subject === aliceSub ? 'a@example.com' : subject === bobSub ? 'b@example.com' : null);
            vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
                // Credential pushes never touch the start trace, the admissions or the queued admission replies.
                if (String(url).endsWith('/ai-credential')) {
                    await onPush?.();
                    const raw = String(init?.body);
                    pushes.push({ url: String(url), raw, body: JSON.parse(raw) as Record<string, unknown>,
                        signature: new Headers(init?.headers).get('x-ezil-signature') });
                    return Response.json({ ok: true, stored: true });
                }
                return worker(url, init);
            }));
            for (const method of ['info', 'warn', 'error', 'log', 'debug'] as const) {
                vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
                    lines.push(args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
                });
            }
            unhookedTools = profileTools;
            const real = profileTools;
            profileTools = async (req) => {
                const op = String((JSON.parse(await req.clone().text()) as { op?: unknown }).op);
                const response = await real(req);
                responses.push({ op, setCookie: response.headers.get('set-cookie'), text: await response.clone().text() });
                return response;
            };
        });
        afterEach(async () => {
            profileTools = unhookedTools;
            // G6, for every case: no cookie and no token, email or subject in any answer or log line.
            const seen = [...responses.map(r => r.text), ...lines].join('\n');
            for (const secret of [...minted, 'a@example.com', 'b@example.com', aliceSub, bobSub]) expect(seen).not.toContain(secret);
            expect(responses.every(r => r.setCookie === null)).toBe(true);
            expect(h.ssrClients).toBe(0);
            Object.assign(h, { mint: undefined, enroll: undefined, enrollConfigured: undefined, enqueueFree: undefined, includedModels: undefined,
                creditsPending: undefined, emailFor: undefined });
            await quiet();
        });

        it('G0: without the Supabase keys (the cases above) no hook does any I/O: no read, enrollment, mint, push or log line', async () => {
            vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
            vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
            port.generation = 1;
            expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body).toMatchObject({ editorAdmission: 'admitted' });
            const sessionId = await openSession();
            expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'connected' });
            expect((await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID())).status).toBe(200);
            await quiet();
            expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
            for (const spy of [h.mint, h.enroll, h.enrollConfigured, h.enqueueFree, h.includedModels, h.creditsPending]) expect(spy).not.toHaveBeenCalled();
            expect(pushes).toEqual([]);
            // Any run that reached an account read logs one line; none did.
            expect(lines.filter(l => l.includes('ezil_universe_profile_ai_credential'))).toEqual([]);
        });

        it('G1: an admitted editor start enrolls the builder once and pushes one signed credential to that computer; a plain start pushes none', async () => {
            port.generation = 1;
            expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body)
                .toEqual({ computerId: ids.a1, status: 'running', reason: null, editorAdmission: 'admitted' });
            await vi.waitFor(() => expect(pushes).toHaveLength(1));
            expect(calls).toEqual(['route:false', 'gate', 'route:true', 'worker', 'boot']);
            expect(workerBodies()).toEqual([AGENT]);
            expect(h.enroll).toHaveBeenCalledExactlyOnceWith(alice, aliceSub);
            expect(h.mint).toHaveBeenCalledExactlyOnceWith({ userId: alice, email: 'a@example.com', sub: aliceSub });
            expect(h.enqueueFree).toHaveBeenCalledOnce();
            expect(vi.mocked(h.enqueueFree!).mock.calls[0]![1]).toBe(alice);
            const sandbox = sandboxOf(alice, ids.a1);
            const [push] = pushes;
            expect(push!.url).toBe(`${WORKER}/sandbox/${sandbox}/ai-credential`);
            expect(push!.body).toEqual({ accessToken: minted[0], includedModels: ['gemini-3.8-flash'], creditsPending: false });
            const t = Number(/^t=(\d+),/.exec(push!.signature ?? '')?.[1]);
            expect(push!.signature).toBe(mintAiCredentialSignature(SECRET, sandbox, push!.raw, t));
            expect((await client`SELECT raw_app_meta_data->>'ezil_role' AS role FROM auth.users WHERE id = ${alice}::uuid`)[0]).toEqual({ role: 'creator' });
            expect(lines.filter(l => l.includes('ezil_universe_profile_ai_credential')).map(l => JSON.parse(l))).toEqual([
                { event: 'ezil_universe_profile_ai_credential', trigger: 'editor_start', outcome: 'pushed', minted: true, revoked: true, enroll: 'ok' }]);

            // A second explicit start: no enrollment or mint (the role is there, the token cached), pushed again.
            expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body).toMatchObject({ editorAdmission: 'admitted' });
            await vi.waitFor(() => expect(pushes).toHaveLength(2));
            expect(h.enroll).toHaveBeenCalledOnce();
            expect(h.mint).toHaveBeenCalledOnce();
            expect(pushes[1]!.body.accessToken).toBe(minted[0]);

            // A plain start renews nothing.
            expect((await tool('computer.start', { computerId: ids.a1 }, randomUUID())).body).toMatchObject({ status: 'running' });
            await quiet();
            expect(pushes).toHaveLength(2);
        });

        it('G2: a send renews the credential of the session\'s computer before it is queued; a non-final result poll renews it only when due', async () => {
            const sessionId = await openSession();
            const key = randomUUID();
            const queuedAtPush: number[] = [];
            onPush = async () => {
                queuedAtPush.push((await client`SELECT 1 FROM public.ezil_agent_operations WHERE user_id = ${alice}::uuid AND idempotency_key = ${key}::uuid`).length);
            };
            const sent = await tool('editor.chat.send', { sessionId, text: 'Summarize this profile' }, key);
            expect(sent).toMatchObject({ status: 200, body: { status: 'queued' } });
            expect(pushes.map(p => p.url)).toEqual([`${WORKER}/sandbox/${sandboxOf(alice, ids.a1)}/ai-credential`]);
            expect(queuedAtPush).toEqual([0]);
            expect(pushes[0]!.body.accessToken).toBe(minted[0]);
            expect(h.enqueueFree).not.toHaveBeenCalled();
            onPush = undefined;
            const operationId = sent.body.operationId;
            const poll = (sub = aliceSub) => tool('editor.chat.result', { sessionId, operationId }, null, sub);
            // The token alice's computer already accepted is not pushed again.
            expect((await poll()).body).toMatchObject({ final: false });
            await quiet();
            expect(pushes).toHaveLength(1);
            // Once a renewal is due (here: a fresh process), a non-final poll renews her own computer, after the response.
            ai.resetProfileAiCredentialForTests();
            expect((await poll()).body).toMatchObject({ final: false });
            await vi.waitFor(() => expect(pushes).toHaveLength(2));
            expect(pushes[1]!.url).toBe(`${WORKER}/sandbox/${sandboxOf(alice, ids.a1)}/ai-credential`);
            expect(pushes[1]!.body.accessToken).toBe(minted[1]);
            // At most once a minute per session; bob's poll of her session is his not_found and renews nothing.
            expect((await poll()).status).toBe(200);
            expect(await poll(bobSub)).toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
            // A final answer renews nothing.
            ai.resetProfileAiCredentialForTests();
            await client`UPDATE public.ezil_agent_operations SET status = 'completed' WHERE id = ${String(operationId)}::uuid`;
            expect((await poll()).body).toMatchObject({ final: true });
            await quiet();
            expect(pushes).toHaveLength(2);
            expect(lines.filter(l => l.includes('ezil_universe_profile_ai_credential')).map(l => JSON.parse(l).trigger)).toEqual(['chat_send', 'chat_result']);
        });

        it('G3: another builder never reaches alice\'s session or computer, and never gets her sandbox', async () => {
            const sessionId = await openSession();
            expect(await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID(), bobSub))
                .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
            expect(await tool('editor.status', { computerId: ids.a1 }, null, bobSub))
                .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
            expect(await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID(), bobSub))
                .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
            await quiet();
            expect(h.mint).not.toHaveBeenCalled();
            expect(h.enroll).not.toHaveBeenCalled();
            expect(pushes).toEqual([]);

            // Bob's own explicit start pushes only to his own sandbox, with a token for him.
            expect((await tool('computer.start', { computerId: ids.b1, forEditor: true }, randomUUID(), bobSub)).body).toMatchObject({ status: 'running' });
            await vi.waitFor(() => expect(pushes).toHaveLength(1));
            expect(pushes[0]!.url).toBe(`${WORKER}/sandbox/${sandboxOf(bob, ids.b1)}/ai-credential`);
            expect(h.mint).toHaveBeenCalledExactlyOnceWith({ userId: bob, email: 'b@example.com', sub: bobSub });
            expect(pushes.some(p => p.url.includes(sandboxOf(alice, ids.a1)))).toBe(false);
        });

        it('G4: editor.status renews a connected, not-ready editor once a minute at most; never another builder\'s or an absent editor', async () => {
            await connectEditor(ids.a1);
            expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'connected', ready: false });
            await vi.waitFor(() => expect(pushes).toHaveLength(1));
            expect(pushes[0]!.url).toBe(`${WORKER}/sandbox/${sandboxOf(alice, ids.a1)}/ai-credential`);
            expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'connected', ready: false });
            expect(await tool('editor.status', { computerId: ids.b1 }, null))
                .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
            await quiet();
            expect(pushes).toHaveLength(1);

            ai.resetProfileAiCredentialForTests();
            await disconnectEditor(ids.a1);
            expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'not_connected' });
            await quiet();
            expect(pushes).toHaveLength(1);
        });

        it('G5: a mint that fails or hangs never changes the send\'s answer, and a hang costs at most the send budget', async () => {
            const sessionId = await openSession();
            const shape = (body: Record<string, unknown>) => ({ ...body, operationId: typeof body.operationId === 'string' && /^[0-9a-f-]{36}$/.test(body.operationId) });
            vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
            const plain = await tool('editor.chat.send', { sessionId, text: 'one' }, randomUUID());
            vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key-for-tests');
            expect(plain.status).toBe(200);
            expect(h.mint).not.toHaveBeenCalled();

            h.mint = vi.fn(async () => { throw new Error('auth down'); });
            const failed = await tool('editor.chat.send', { sessionId, text: 'two' }, randomUUID());
            expect({ status: failed.status, body: shape(failed.body) }).toEqual({ status: plain.status, body: shape(plain.body) });
            expect(h.mint).toHaveBeenCalledOnce();

            ai.resetProfileAiCredentialForTests();
            let release!: (error: Error) => void;
            h.mint = vi.fn(() => new Promise<never>((_resolve, reject) => { release = reject; }));
            const started = Date.now();
            const hung = await tool('editor.chat.send', { sessionId, text: 'three' }, randomUUID());
            const took = Date.now() - started;
            expect({ status: hung.status, body: shape(hung.body) }).toEqual({ status: plain.status, body: shape(plain.body) });
            expect(took).toBeGreaterThanOrEqual(2_900);
            expect(took).toBeLessThan(3_000 + 2_000);
            release(new Error('released'));
            await quiet();
            expect(pushes).toEqual([]);
        }, 20_000);

        const aiLines = () => lines.filter(l => l.includes('ezil_universe_profile_ai_credential')).map(l => JSON.parse(l) as Record<string, unknown>);
        const noAiIo = () => {
            for (const spy of [h.mint, h.enroll, h.enqueueFree, h.includedModels, h.creditsPending]) expect(spy).not.toHaveBeenCalled();
            expect(pushes).toEqual([]);
            expect(aiLines()).toEqual([]);
        };

        it('G7: with the delegated editor switch off no hook runs, so nothing is enrolled, minted or pushed ahead of the refused send', async () => {
            const sessionId = await openSession();
            for (const name of ['EZIL_DELEGATED_EDITOR_SESSIONS', 'EZIL_EDITOR_BRIDGE']) {
                vi.stubEnv(name, '');
                expect(await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID()))
                    .toEqual({ status: 501, body: { error: { code: 'op_unavailable', retryable: false } } });
                vi.stubEnv(name, 'enabled');
            }
            await quiet();
            noAiIo();
            // Switched back on, the same send renews first: the hooks are wired, only the switch held them.
            expect((await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID())).status).toBe(200);
            expect(pushes).toHaveLength(1);
        });

        it('G8: with any Worker but the staging one configured no hook does any I/O (the second staging-only guard)', async () => {
            const sessionId = await openSession();
            vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', 'https://api-desktop.ezil.work');
            expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'connected' });
            const sent = await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID());
            expect(sent.status).toBe(200);
            expect((await tool('editor.chat.result', { sessionId, operationId: sent.body.operationId }, null)).body).toMatchObject({ final: false });
            await quiet();
            noAiIo();
        });

        it('G9: an account whose email is unconfirmed (phone-confirmed, role present) is never minted for', async () => {
            const sessionId = await openSession();
            await client`UPDATE auth.users SET email_confirmed_at = NULL, phone_confirmed_at = now(),
                raw_app_meta_data = raw_app_meta_data || '{"ezil_role":"creator"}'::jsonb WHERE id = ${alice}::uuid`;
            try {
                // The delegation lookup takes a phone confirmation, so the op itself runs.
                expect((await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID())).status).toBe(200);
                await quiet();
                expect(h.mint).not.toHaveBeenCalled();
                expect(h.enroll).not.toHaveBeenCalled();
                expect(pushes).toEqual([]);
                expect(aiLines()).toEqual([{ event: 'ezil_universe_profile_ai_credential', trigger: 'chat_send', outcome: 'account_unbound',
                    minted: false, revoked: null, enroll: null }]);
            } finally {
                await client`UPDATE auth.users SET email_confirmed_at = now(), phone_confirmed_at = NULL WHERE id = ${alice}::uuid`;
            }
        });

        it('G9: readLinkedAiAccount answers only an active account with a confirmed email', async () => {
            const { readLinkedAiAccount } = await import('@/server/api/delegation-store');
            const created: string[] = [];
            const account = async (fields: { email_confirmed_at?: string | null; phone_confirmed_at?: string | null; banned_until?: string | null;
                deleted_at?: string | null; is_anonymous?: boolean }) => {
                const id = randomUUID();
                created.push(id);
                const f = { email_confirmed_at: 'now', phone_confirmed_at: null, banned_until: null, deleted_at: null, is_anonymous: false, ...fields };
                const at = (value: string | null) => (value === null ? null : new Date(Date.now() + (value === 'now' ? 0 : Number(value))).toISOString());
                await client`INSERT INTO auth.users (id, email, email_confirmed_at, phone_confirmed_at, banned_until, deleted_at, is_anonymous, raw_app_meta_data)
                    VALUES (${id}::uuid, ${`Mixed.${id.slice(0, 8)}@Example.com`}, ${at(f.email_confirmed_at)}::timestamptz, ${at(f.phone_confirmed_at)}::timestamptz,
                        ${at(f.banned_until)}::timestamptz, ${at(f.deleted_at)}::timestamptz, ${f.is_anonymous},
                        jsonb_build_object('auth0_sub', ${`auth0|${id}`}::text, 'ezil_role', 'creator'))`;
                return id;
            };
            try {
                const active = await account({});
                expect(await readLinkedAiAccount(h.db as never, active))
                    .toEqual({ email: `mixed.${active.slice(0, 8)}@example.com`, auth0Sub: `auth0|${active}`, ezilRole: 'creator' });
                // A ban that ended no longer counts.
                expect(await readLinkedAiAccount(h.db as never, await account({ banned_until: '-60000' }))).not.toBeNull();
                for (const fields of [{ email_confirmed_at: null, phone_confirmed_at: 'now' }, { banned_until: '3600000' }, { is_anonymous: true },
                    { deleted_at: 'now' }]) {
                    expect(await readLinkedAiAccount(h.db as never, await account(fields)), JSON.stringify(fields)).toBeNull();
                }
                expect(await readLinkedAiAccount(h.db as never, randomUUID())).toBeNull();
            } finally {
                await client`DELETE FROM auth.users WHERE id = ANY(${created}::uuid[])`;
            }
        });

        it('G10: an EZiL ID token without a verified email gets no renewal (the browser bridge refuses such a sign-in)', async () => {
            h.emailFor = () => null;
            port.generation = 1;
            expect((await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID())).body).toMatchObject({ editorAdmission: 'admitted' });
            const sessionId = await openSession();
            expect((await tool('editor.status', { computerId: ids.a1 }, null)).body).toMatchObject({ editor: 'connected' });
            const sent = await tool('editor.chat.send', { sessionId, text: 'hi' }, randomUUID());
            expect(sent.status).toBe(200);
            expect((await tool('editor.chat.result', { sessionId, operationId: sent.body.operationId }, null)).body).toMatchObject({ final: false });
            await quiet();
            noAiIo();
        });

        it('G11: a chat the editor accepted warms the credential of that computer, so the first send needs no cold mint', async () => {
            const raw = JSON.stringify({ protocol: 2, seq: 1, ownerId: `w-${randomUUID()}`, epoch: 0 });
            const ts = String(Math.floor(Date.now() / 1000));
            const sandbox = sandboxOf(alice, ids.a1);
            expect((await syncRoute(new Request(new URL('/api/editor-bridge/v1/sync', OS), {
                method: 'POST', body: raw,
                headers: { 'content-type': 'application/json', 'x-ezil-sandbox': sandbox, 'x-ezil-timestamp': ts,
                    'x-ezil-signature': signEditorSync(SECRET, ts, sandbox, new TextEncoder().encode(raw)) },
            }))).status).toBe(200);
            // No editor reply within the create wait: the chat is accepted (pending), which is enough to warm.
            expect((await tool('editor.chat.open', { computerId: ids.a1 }, randomUUID())).body).toMatchObject({ status: 'accepted' });
            await vi.waitFor(() => expect(pushes).toHaveLength(1));
            expect(pushes[0]!.url).toBe(`${WORKER}/sandbox/${sandbox}/ai-credential`);
            expect(h.mint).toHaveBeenCalledExactlyOnceWith({ userId: alice, email: 'a@example.com', sub: aliceSub });
            expect(h.enqueueFree).not.toHaveBeenCalled();
            expect(aiLines().map(l => l.trigger)).toEqual(['chat_open']);
            // Bob opening a chat on alice's computer is his not_found and warms nothing.
            expect(await tool('editor.chat.open', { computerId: ids.a1 }, randomUUID(), bobSub))
                .toEqual({ status: 404, body: { error: { code: 'not_found', retryable: false } } });
            await quiet();
            expect(pushes).toHaveLength(1);
        }, 20_000);

        it('G6: no profile answer sets a cookie or carries the token, and no op touches the SSR cookie client', async () => {
            port.generation = 1;
            await tool('computer.start', { computerId: ids.a1, forEditor: true }, randomUUID());
            await vi.waitFor(() => expect(pushes).toHaveLength(1));
            const sessionId = await openSession();
            await tool('editor.status', { computerId: ids.a1 }, null);
            const sent = await tool('editor.chat.send', { sessionId, text: 'hello' }, randomUUID());
            await tool('editor.chat.result', { sessionId, operationId: sent.body.operationId }, null);
            await tool('computer.ensure', {}, randomUUID());
            expect(responses.map(r => r.op)).toEqual(['computer.start', 'editor.status', 'editor.chat.send', 'editor.chat.result', 'computer.ensure']);
            expect(responses.map(r => r.setCookie)).toEqual([null, null, null, null, null]);
            expect(minted.length).toBeGreaterThan(0);
            // The checks over every answer and log line run after each case (afterEach above).
        });
    });
});
