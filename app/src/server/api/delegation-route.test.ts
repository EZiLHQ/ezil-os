/**
 * The real `/api/trpc` route, context and procedure gate for delegated computer reads, on disposable PostgreSQL
 * (`EZIL_PG_TEST_URL`). Only the Supabase cookie/Bearer client is mocked, so a cookie fallback is observable.
 */
import { randomUUID, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
    const url = process.env.EZIL_PG_TEST_URL;
    const schema = `delegation_route_test_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    // env.ts validates at import; these are inert placeholders (no live service is contacted).
    process.env.SUPABASE_DATABASE_URL ||= url ?? 'postgres://unused:unused@127.0.0.1:1/unused';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://project.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'anon-key-placeholder';
    return { url, schema, cookieUser: { current: null as null | { id: string } }, bearerUser: { current: null as null | { id: string } } };
});

vi.mock('server-only', () => ({}));
vi.mock('@/server/db', async () => {
    const [{ drizzle }, postgresModule, schemaModule, { SQL, StringChunk, sql }] = await Promise.all([
        import('drizzle-orm/postgres-js'), import('postgres'), import('@/server/db/schema'), import('drizzle-orm')]);
    const client = postgresModule.default(fixture.url ?? 'postgres://unused:unused@127.0.0.1:1/unused',
        { max: 8, prepare: false, onnotice: () => {}, connection: { search_path: fixture.schema } });
    const real = drizzle(client, { schema: schemaModule });
    const local = (q: string) => q.replaceAll('public.', `${fixture.schema}.`).replaceAll('auth.users', `${fixture.schema}.auth_users`);
    const scoped = (q: InstanceType<typeof SQL>): InstanceType<typeof SQL> => sql.join(q.queryChunks.map(chunk => chunk instanceof StringChunk
        ? sql.raw(local(chunk.value.join(''))) : chunk instanceof SQL ? scoped(chunk) : chunk), sql.empty());
    const db = new Proxy(real, { get: (target, key, receiver) => key === 'execute'
        ? (q: InstanceType<typeof SQL>) => target.execute(scoped(q)) : key === 'transaction' ? (operation: (tx: { execute: (q: InstanceType<typeof SQL>) => unknown }) => Promise<unknown>) =>
            target.transaction(tx => operation({ execute: q => tx.execute(scoped(q)) })) : Reflect.get(target, key, receiver) });
    return { db, __client: client };
});
const gotrue = vi.hoisted(() => ({ createUser: vi.fn() }));
vi.mock('@/server/auth/supabase-admin', () => ({ createAdminClient: () => ({ auth: { admin: gotrue } }) }));

/**
 * Supabase session tokens as the real context sees them: JWT-shaped, with no `client_id` claim. The OS API refuses
 * any other credential, on the bearer and on the cookie session, before asking Supabase Auth (`oauth-client-token.ts`).
 */
const sessionToken = (sub: string) =>
    `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
const GOOD_BEARER = sessionToken('bearer-user');
const COOKIE_SESSION = sessionToken('cookie-user');
const createClient = vi.fn(async () => ({
    auth: {
        getUser: async (jwt?: string) => jwt === undefined
            ? { data: { user: fixture.cookieUser.current }, error: null }
            : fixture.bearerUser.current && jwt === GOOD_BEARER ? { data: { user: fixture.bearerUser.current }, error: null }
                : { data: { user: null }, error: { message: 'invalid' } },
        getSession: async () => ({ data: { session: fixture.cookieUser.current ? { access_token: COOKIE_SESSION } : null } }),
    },
}));
vi.mock('@/utils/supabase/server', () => ({ createClient }));

import postgres from 'postgres';

import {
    AUTH_USERS_DDL, CLIENT_ID, delegationEnv, mcpInput, readClaims, readUrl, signAssertion, signingKey, type SigningKey,
} from './delegation.test-support';

const ROOT = path.resolve(__dirname, '../../../..');
const route = await import('@/app/api/trpc/[trpc]/route');
const { appRouter } = await import('./root');
const { createTRPCContext, createTRPCRouter, publicProcedure } = await import('./trpc');
const dbModule = await import('@/server/db') as unknown as { db: never; __client: ReturnType<typeof postgres> };

describe.skipIf(!fixture.url)('delegated computer reads through the real /api/trpc route', () => {
    const admin = fixture.url ? postgres(fixture.url, { max: 2, prepare: false, onnotice: () => {} }) : null;
    const s = fixture.schema;
    let key: SigningKey;
    let created = false;
    const owner = randomUUID();
    const stranger = randomUUID();
    const auth0Owner = randomUUID();
    const AUTH0_SUB = `auth0|${randomUUID()}`;
    const live = [randomUUID(), randomUUID()];
    const deleted = randomUUID();
    const foreign = randomUUID();

    beforeAll(async () => {
        await admin!.unsafe(`CREATE SCHEMA ${s}`); created = true;
        await admin!.unsafe(AUTH_USERS_DDL(s));
        await admin!.unsafe(`CREATE TABLE ${s}.ezil_computers (id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL DEFAULT 'Computer',
            slot smallint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), last_opened_at timestamptz NULL, deleted_at timestamptz NULL, metadata jsonb NULL)`);
        await admin!.unsafe(readFileSync(path.join(ROOT, 'app/drizzle/0030_delegation_replay.sql'), 'utf8').replaceAll('public.', `${s}.`));
        await admin!.unsafe(`INSERT INTO ${s}.auth_users (id, email_confirmed_at, raw_app_meta_data) VALUES
            ('${owner}', now(), '{}'), ('${stranger}', now(), '{}'), ('${auth0Owner}', now(), '{"auth0_sub":"${AUTH0_SUB}"}')`);
        await admin!.unsafe(`INSERT INTO ${s}.ezil_computers (id, user_id, slot, deleted_at) VALUES
            ('${live[0]}', '${owner}', 1, NULL), ('${live[1]}', '${owner}', 2, NULL), ('${deleted}', '${owner}', 1, now()),
            ('${foreign}', '${stranger}', 1, NULL), ('${randomUUID()}', '${auth0Owner}', 1, NULL)`);
        key = await signingKey();
    });
    afterAll(async () => {
        try { if (created) await admin!.unsafe(`DROP SCHEMA ${s} CASCADE`); }
        finally { await admin?.end(); await dbModule.__client.end(); }
    });
    beforeEach(() => {
        vi.unstubAllGlobals();
        gotrue.createUser.mockReset();
        gotrue.createUser.mockImplementation(async ({ email, app_metadata }) => {
            const id = randomUUID();
            await admin!.unsafe(`INSERT INTO ${s}.auth_users (id,email,email_confirmed_at,raw_app_meta_data) VALUES ($1,$2,now(),$3::text::jsonb)`,
                [id, email, JSON.stringify(app_metadata)]);
            return { data: { user: { id } }, error: null };
        });
        createClient.mockClear();
        fixture.cookieUser.current = null;
        fixture.bearerUser.current = null;
        vi.unstubAllEnvs();
        for (const [name, value] of Object.entries({ ...delegationEnv([key]), EZIL_DELEGATED_COMPUTER_READS: 'enabled' })) vi.stubEnv(name, value);
        vi.spyOn(console, 'info').mockImplementation(() => {});
    });

    const ledger = async () => Number((await admin!.unsafe(`SELECT count(*)::int AS n FROM ${s}.ezil_delegation_replay`))[0]!.n);
    const call = async (url: string, assertion: string, init: RequestInit = {}) => {
        const res = await route.GET(new Request(url, { ...init, headers: { authorization: `EZiL-Delegation ${assertion}`, ...(init.headers ?? {}) } }));
        return { status: res.status, body: await res.json() as { result?: { data: { json: unknown } }; error?: { json: { data: { code: string } } } } };
    };
    const list = async (sub: string = owner, extra = {}) => signAssertion(key, readClaims(sub, 'computer.list', '', extra));
    const getFor = async (id: string, sub: string = owner) => {
        const input = mcpInput({ id });
        return { url: readUrl('computer.get', input), assertion: await signAssertion(key, readClaims(sub, 'computer.get', input)) };
    };

    it('lists only the caller\'s own live computers, and gets an own one with the exact MCP input serialisation', async () => {
        const res = await call(readUrl('computer.list'), await list());
        expect(res.status).toBe(200);
        expect((res.body.result!.data.json as { id: string }[]).map(c => c.id).sort()).toEqual([...live].sort());
        const own = await getFor(live[1]!);
        const got = await call(own.url, own.assertion);
        expect(got.status).toBe(200);
        expect(got.body.result!.data.json).toMatchObject({ id: live[1], userId: owner });
        expect(createClient).not.toHaveBeenCalled();
    });

    it('answers NOT_FOUND for a foreign or deleted computer', async () => {
        for (const id of [foreign, deleted]) {
            const g = await getFor(id);
            const res = await call(g.url, g.assertion);
            expect(res.status).toBe(404);
            expect(res.body.error!.json.data.code).toBe('NOT_FOUND');
        }
    });

    it('resolves a linked EZiL ID subject to its account', async () => {
        const res = await call(readUrl('computer.list'), await list(AUTH0_SUB, { idp_iss: 'https://id.ezil.work/' }));
        expect(res.status).toBe(200);
        expect((res.body.result!.data.json as { userId: string }[]).every(c => c.userId === auth0Owner)).toBe(true);
    });

    it('admits each assertion once; an unknown account still burns its jti', async () => {
        const assertion = await list();
        expect((await call(readUrl('computer.list'), assertion)).status).toBe(200);
        expect((await call(readUrl('computer.list'), assertion)).status).toBe(401);
        const before = await ledger();
        expect((await call(readUrl('computer.list'), await list(randomUUID()))).status).toBe(401);
        expect(await ledger()).toBe(before + 1);
        expect(createClient).not.toHaveBeenCalled();
    });

    it('rejects anything but one plain bound GET read before verification or I/O, with no cookie fallback', async () => {
        fixture.cookieUser.current = { id: owner }; // a cookie is present: it must never be used for a delegated request
        const own = await getFor(live[0]!);
        const listAssertion = await list();
        const before = await ledger();
        // A POST to a query path is refused by tRPC itself (405); a POST to a mutation path reaches the gate (401).
        for (const [procedure, status] of [['computer.list', 405], ['computer.create', 401], ['computer.getOrCreateDefault', 401]] as const) {
            const res = await route.POST(new Request(readUrl(procedure), { method: 'POST', headers: { authorization: `EZiL-Delegation ${listAssertion}`,
                'content-type': 'application/json' }, body: '{"json":{}}' }));
            expect(res.status, `POST ${procedure}`).toBe(status);
            expect(await res.text()).not.toContain('"result"');
        }
        const refused: [string, () => Promise<Response>][] = [
            ['GET with Content-Length', async () => route.GET(new Request(readUrl('computer.list'), { headers: { authorization: `EZiL-Delegation ${listAssertion}`, 'content-length': '2' } }))],
            ['batch', async () => route.GET(new Request(`${readUrl('computer.list,computer.get')}?batch=1`, { headers: { authorization: `EZiL-Delegation ${listAssertion}` } }))],
            ['batch flag', async () => route.GET(new Request(`${readUrl('computer.list')}?batch=1`, { headers: { authorization: `EZiL-Delegation ${listAssertion}` } }))],
            ['trailing path', async () => route.GET(new Request(`${readUrl('computer.list')}/`, { headers: { authorization: `EZiL-Delegation ${listAssertion}` } }))],
            ['encoded path', async () => route.GET(new Request(readUrl('computer%2Elist'), { headers: { authorization: `EZiL-Delegation ${listAssertion}` } }))],
            ['extra param', async () => route.GET(new Request(`${own.url}&extra=1`, { headers: { authorization: `EZiL-Delegation ${own.assertion}` } }))],
            ['duplicate input', async () => route.GET(new Request(`${own.url}&input=x`, { headers: { authorization: `EZiL-Delegation ${own.assertion}` } }))],
            ['tampered input', async () => route.GET(new Request(readUrl('computer.get', mcpInput({ id: live[1] })), { headers: { authorization: `EZiL-Delegation ${own.assertion}` } }))],
            ['missing input', async () => route.GET(new Request(readUrl('computer.get'), { headers: { authorization: `EZiL-Delegation ${own.assertion}` } }))],
            ['list assertion on get', async () => route.GET(new Request(own.url, { headers: { authorization: `EZiL-Delegation ${listAssertion}` } }))],
            ['other read path', async () => route.GET(new Request(readUrl('computer.systemInfo', mcpInput({ id: live[0] })), { headers: { authorization: `EZiL-Delegation ${own.assertion}` } }))],
        ];
        for (const [name, send] of refused) {
            const res = await send();
            expect(res.status, name).toBe(401);
        }
        expect(await ledger()).toBe(before);
        expect(createClient).not.toHaveBeenCalled();
        // The untouched assertions are still usable exactly once: nothing above consumed them.
        expect((await call(own.url, own.assertion)).status).toBe(200);
    });

    it('rejects while the gate is off or the pins are incomplete, with no cookie, ledger or account I/O', async () => {
        fixture.cookieUser.current = { id: owner };
        const before = await ledger();
        for (const [name, value] of [['EZIL_DELEGATED_COMPUTER_READS', ''], ['EZIL_DELEGATED_COMPUTER_READS', 'true'],
            ['EZIL_DELEGATION_PUBLIC_JWKS', ''], ['EZIL_DELEGATION_CLIENT_IDS', ''], ['EZIL_DELEGATION_AUDIENCE', 'https://other-os.test']] as const) {
            vi.stubEnv(name, value);
            expect((await call(readUrl('computer.list'), await list())).status, `${name}=${value}`).toBe(401);
            vi.stubEnv(name, name === 'EZIL_DELEGATED_COMPUTER_READS' ? 'enabled' : delegationEnv([key])[name as keyof ReturnType<typeof delegationEnv>]);
        }
        expect(await ledger()).toBe(before);
        expect(createClient).not.toHaveBeenCalled();
    });

    it('rejects when the replay ledger is unavailable, and never creates it', async () => {
        await admin!.unsafe(`ALTER TABLE ${s}.ezil_delegation_replay RENAME TO ezil_delegation_replay_hidden`);
        try {
            expect((await call(readUrl('computer.list'), await list())).status).toBe(401);
            expect(await admin!.unsafe(`SELECT to_regclass('${s}.ezil_delegation_replay') AS t`)).toEqual([{ t: null }]);
        } finally {
            await admin!.unsafe(`ALTER TABLE ${s}.ezil_delegation_replay_hidden RENAME TO ezil_delegation_replay`);
        }
    });

    it('confines an accepted assertion to its one read at the common public and protected base', async () => {
        const accepted = { db: dbModule.db, headers: new Headers(), user: { id: owner, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' },
            delegation: { status: 'accepted' as const, call: { jti: randomUUID(), clientId: CLIENT_ID, userId: owner, procedure: 'computer.list' } } };
        const caller = appRouter.createCaller(accepted);
        await expect(caller.computer.list()).resolves.toHaveLength(2);
        for (const attempt of [() => caller.computer.get({ id: live[0]! }), () => caller.computer.systemInfo({ id: live[0]! } as never),
            () => caller.computer.create({}), () => caller.computer.getOrCreateDefault(), () => caller.computer.delete({ id: live[0]! } as never)]) {
            await expect(attempt()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        }
        const pub = createTRPCRouter({ ping: publicProcedure.query(() => 'pong') });
        await expect(pub.createCaller(accepted).ping()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        await expect(pub.createCaller({ ...accepted, delegation: { status: 'rejected' } }).ping()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        await expect(pub.createCaller({ db: dbModule.db, headers: new Headers(), user: null }).ping()).resolves.toBe('pong');
    });

    it('a context built without the actual request line rejects a delegation (no binding, no ledger write)', async () => {
        const before = await ledger();
        const ctx = await createTRPCContext({ headers: new Headers({ authorization: `EZiL-Delegation ${await list()}` }) });
        expect(ctx).toMatchObject({ user: null, delegation: { status: 'rejected' } });
        await expect(appRouter.createCaller(ctx).computer.list()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(await ledger()).toBe(before);
        expect(createClient).not.toHaveBeenCalled();
    });

    const connector = 'https://connect-staging.ezil.work';
    const stageOs = 'https://os-staging.ezil.work';
    const audience = 'staging-connector-auth0-client';
    const issuer = 'https://id.ezil.work/';
    const procedure = 'account.completeMcpConnection';
    const nonce = 'a'.repeat(43);
    async function bootstrapSetup() {
        vi.stubEnv('EZIL_DELEGATION_ISSUER', connector);
        vi.stubEnv('EZIL_DELEGATION_AUDIENCE', stageOs);
        vi.stubEnv('EZIL_DELEGATED_ONBOARDING', 'enabled');
        vi.stubEnv('EZIL_MCP_IDENTITY_BOOTSTRAP_AUTH0_CLIENT_ID', audience);
        const alg = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
        const keys = await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
        const jwk = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
        const id = randomUUID();
        vi.stubGlobal('fetch', vi.fn(async url => {
            expect(new URL(String(url)).href).toBe(issuer + '.well-known/jwks.json');
            return Response.json({ keys: [{ ...jwk, kid: id }] });
        }));
        return async (sub: string, email: string, extras: Record<string, unknown> = {}) => {
            const t = Math.floor(Date.now() / 1000);
            const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
            const body = b64({ alg: 'RS256', kid: id }) + '.' + b64({
                iss: issuer, aud: audience, sub, email, email_verified: true, nonce, iat: t, exp: t + 300, ...extras,
            });
            const sig = await webcrypto.subtle.sign(alg, keys.privateKey, Buffer.from(body));
            return body + '.' + Buffer.from(sig).toString('base64url');
        };
    }
    async function bootstrapDecision(subject: string, input: unknown, extras: Record<string, unknown> = {}) {
        const body = mcpInput(input);
        const proof = await signAssertion(key, readClaims(subject, 'computer.list', body, {
            iss: connector, aud: stageOs, idp_iss: issuer, proc: procedure, scope: 'ezil:account:bootstrap', ...extras,
        }));
        return () => route.POST(new Request(readUrl(procedure, undefined, stageOs), { method: 'POST', body,
            headers: { authorization: 'EZiL-Delegation ' + proof, 'content-type': 'application/json' } }));
    }

    function bootstrapRequest(subject: string, token: string, extras: Record<string, unknown> = {}) {
        return bootstrapDecision(subject, { decision: 'allow', idToken: token, nonce }, extras);
    }

    it('records the exact consent-only denial through the whole replay window and refuses a stale Allow without identity I/O', async () => {
        const oidc = await bootstrapSetup();
        const jti = randomUUID();
        const subject = 'auth0|' + randomUUID();
        const email = 'denied-owner@example.test';
        const denied = await bootstrapDecision('mcp-consent|' + jti, { decision: 'deny' }, { jti });
        const allow = await bootstrapRequest(subject, await oidc(subject, email), { jti });
        const receipt = await denied();
        expect(receipt.status).toBe(200);
        expect(await receipt.json()).toMatchObject({ result: { data: { json: { denied: true } } } });
        expect((await allow()).status).toBe(401);
        expect((await denied()).status).toBe(401);
        const [replay] = await admin!.unsafe(`SELECT extract(epoch FROM expires_at-now())::int AS remaining
            FROM ${s}.ezil_delegation_replay WHERE jti=$1`, [jti]);
        expect(replay!.remaining).toBeGreaterThanOrEqual(590);
        expect(gotrue.createUser).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(createClient).not.toHaveBeenCalled();
    });

    it('rejects any Deny with an upstream identity subject or proof fields', async () => {
        await bootstrapSetup();
        const subject = 'auth0|' + randomUUID();
        expect((await (await bootstrapDecision(subject, { decision: 'deny' }))()).status).toBe(401);
        const jti = randomUUID();
        const extraneous = await bootstrapDecision('mcp-consent|' + jti, {
            decision: 'deny', idToken: 'private.fixture.proof', nonce,
        }, { jti });
        expect((await extraneous()).status).toBe(400);
        expect(fetch).not.toHaveBeenCalled();
        expect(gotrue.createUser).not.toHaveBeenCalled();
    });

    it('registers an authenticated first-use owner once and returns zero through actual delegated discovery', async () => {
        const oidc = await bootstrapSetup();
        const subject = 'auth0|' + randomUUID();
        const email = 'First-owner@example.test';
        const send = await bootstrapRequest(subject, await oidc(subject, email));
        expect(await call(readUrl('computer.list', undefined, stageOs), await list(subject, {
            iss: connector, aud: stageOs, idp_iss: issuer,
        }))).toMatchObject({ status: 401 });
        const outcomes = await Promise.all([send(), send()]);
        expect(outcomes.map(r => r.status).sort()).toEqual([200, 401]);
        expect(await outcomes.find(r => r.ok)!.json()).toMatchObject({ result: { data: { json: { ready: true } } } });
        expect(gotrue.createUser).toHaveBeenCalledExactlyOnceWith({
            email: email.toLowerCase(), email_confirm: true, app_metadata: { auth0_sub: subject },
        });
        const signed = await list(subject, { iss: connector, aud: stageOs, idp_iss: issuer });
        expect(await call(readUrl('computer.list', undefined, stageOs), signed)).toMatchObject({
            status: 200, body: { result: { data: { json: [] } } },
        });
        expect(createClient).not.toHaveBeenCalled();
    });

    it('refuses wrong audience, subject, unverified email, unapproved client, and same-email unlinked account', async () => {
        const oidc = await bootstrapSetup();
        const subject = 'auth0|' + randomUUID();
        const email = 'existing-unlinked@example.test';
        const blocked = randomUUID();
        await admin!.unsafe(`INSERT INTO ${s}.auth_users (id,email,email_confirmed_at,raw_app_meta_data) VALUES ($1,$2,now(),'{}')`, [blocked, email]);
        for (const [proof, claims] of [
            [await oidc(subject, email, { aud: 'wrong-auth0-app' }), {}],
            [await oidc('auth0|wrong', email), {}],
            [await oidc(subject, email, { email_verified: false }), {}],
            [await oidc(subject, email), { client_id: 'unapproved-connector' }],
        ] as const) expect((await (await bootstrapRequest(subject, proof, claims))()).status).toBe(401);
        expect((await (await bootstrapRequest(subject, await oidc(subject, email)))()).status).toBe(409);
        expect(gotrue.createUser).not.toHaveBeenCalled();
        expect(await admin!.unsafe(`SELECT raw_app_meta_data FROM ${s}.auth_users WHERE id=$1`, [blocked])).toEqual([{ raw_app_meta_data: {} }]);
    });

    it('serializes separately approved assertions and recovers an ambiguous provider create only by verified linked subject', async () => {
        const oidc = await bootstrapSetup();
        const subject = 'auth0|' + randomUUID();
        const provision = gotrue.createUser.getMockImplementation()!;
        gotrue.createUser.mockImplementation(async (body) => {
            await provision(body);
            throw new Error('synthetic lost provider response');
        });
        const one = await bootstrapRequest(subject, await oidc(subject, 'one@example.test'));
        const two = await bootstrapRequest(subject, await oidc(subject, 'two@example.test'));
        expect((await Promise.all([one(), two()])).map(r => r.status)).toEqual([200, 200]);
        expect(gotrue.createUser).toHaveBeenCalledOnce();
    });

    it('keeps ordinary cookie and Bearer behaviour', async () => {
        fixture.cookieUser.current = { id: owner };
        const cookie = await route.GET(new Request(readUrl('computer.list')));
        expect(cookie.status).toBe(200);
        fixture.cookieUser.current = null;
        fixture.bearerUser.current = { id: stranger };
        const bearer = await route.GET(new Request(readUrl('computer.list'), { headers: { authorization: `Bearer ${GOOD_BEARER}` } }));
        expect(((await bearer.json()) as { result: { data: { json: { id: string }[] } } }).result.data.json.map(c => c.id)).toEqual([foreign]);
        fixture.cookieUser.current = { id: owner };
        expect((await route.GET(new Request(readUrl('computer.list'), { headers: { authorization: 'Bearer bad' } }))).status).toBe(401);
        expect(createClient).toHaveBeenCalledTimes(3);
    });
});
