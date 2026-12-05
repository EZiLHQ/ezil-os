/**
 * The OS API privilege boundary for OAuth client tokens (`oauth-client-token.ts`), end to end through the real
 * `createTRPCContext` and `protectedProcedure`: a token GoTrue minted for an approved app (EZiL Chat) is a valid
 * Supabase token for that person, and every OS procedure still answers UNAUTHORIZED, whether the app presents it as a
 * bearer or forges the session cookie with it. Only Supabase Auth is stubbed, and it accepts the client token, the
 * way `GET /auth/v1/user` does.
 */
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    sessionToken: null as string | null,
    cookieUser: null as { id: string } | null,
    getUserCalls: [] as (string | undefined)[],
    db: { execute: vi.fn() },
}));
const ALICE = { id: '0a1b2c3d-0000-4000-8000-00000000a11c', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' };
vi.mock('server-only', () => ({}));
vi.mock('@/server/db', () => ({ db: h.db }));
vi.mock('@/server/lib/compute/pool-presence', () => ({ notePoolPresence: vi.fn() }));
vi.mock('@/utils/supabase/server', () => ({
    createClient: async () => ({
        auth: {
            // GoTrue: any token that is a JWT for Alice is Alice, `client_id` or not.
            getUser: async (jwt?: string) => {
                h.getUserCalls.push(jwt);
                if (jwt === undefined) return { data: { user: h.cookieUser }, error: null };
                return jwt.split('.').length === 3 ? { data: { user: ALICE }, error: null } : { data: { user: null }, error: { message: 'bad' } };
            },
            getSession: async () => ({ data: { session: h.sessionToken === null ? null : { access_token: h.sessionToken } } }),
        },
    }),
}));

import { bearerToken, cookieSessionUser, hasOAuthClientClaim, isOAuthClientToken } from './oauth-client-token';
import { createCallerFactory, createTRPCContext, createTRPCRouter, protectedProcedure } from './trpc';

const jwt = (claims: Record<string, unknown>) =>
    `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const SESSION = jwt({ sub: ALICE.id, role: 'authenticated', aud: 'authenticated', session_id: 's1' });
const CHAT = jwt({ sub: ALICE.id, role: 'authenticated', aud: 'authenticated', client_id: '9f1c6c1e-0000-4000-8000-00000000c4a7' });

/** A stand-in OS procedure with the real gate: what `computer.list` and friends are built on. */
const router = createTRPCRouter({ whoami: protectedProcedure.query(({ ctx }) => ctx.user.id) });
const call = async (headers: Headers) => createCallerFactory(router)(await createTRPCContext({ headers })).whoami();

beforeEach(() => { h.sessionToken = null; h.cookieUser = null; h.getUserCalls = []; });

describe('isOAuthClientToken', () => {
    it('is false for an ordinary Supabase session token', () => {
        expect(isOAuthClientToken(SESSION)).toBe(false);
    });

    it('is true for any token with a client_id claim, whatever its value', () => {
        expect(isOAuthClientToken(CHAT)).toBe(true);
        expect(isOAuthClientToken(jwt({ sub: ALICE.id, client_id: '' }))).toBe(true);
        expect(isOAuthClientToken(jwt({ sub: ALICE.id, client_id: null }))).toBe(true);
        expect(isOAuthClientToken(jwt({ sub: ALICE.id, client_id: 0 }))).toBe(true);
    });

    it('fails closed on anything it cannot read', () => {
        for (const token of ['', 'a.b', 'a..c', 'a.b.c.d', 'x.bm90LWpzb24.y', `x.${Buffer.from('null').toString('base64url')}.y`,
            `x.${Buffer.from('"s"').toString('base64url')}.y`, `x.${Buffer.from('[]').toString('base64url')}.y`]) {
            expect(isOAuthClientToken(token), JSON.stringify(token)).toBe(true);
        }
    });

    it('a client_id nested in app_metadata is not the claim', () => {
        expect(isOAuthClientToken(jwt({ sub: ALICE.id, app_metadata: { client_id: 'x' } }))).toBe(false);
    });
});

describe('hasOAuthClientClaim (the proxy\'s narrower test)', () => {
    it('is true only for a readable JWT carrying client_id', () => {
        expect(hasOAuthClientClaim(CHAT)).toBe(true);
        expect(hasOAuthClientClaim(jwt({ sub: ALICE.id, client_id: '' }))).toBe(true);
        expect(hasOAuthClientClaim(SESSION)).toBe(false);
    });

    it('leaves every non-JWT bearer (cron secrets, HMAC values) to its own route', () => {
        for (const token of ['', 'cron-secret', 'a.b', 't=1.v1=abc.def', 'x.bm90LWpzb24.y', `x.${Buffer.from('[]').toString('base64url')}.y`]) {
            expect(hasOAuthClientClaim(token), JSON.stringify(token)).toBe(false);
        }
    });
});

describe('bearerToken', () => {
    it('reads the token of a Bearer header and nothing else', () => {
        expect(bearerToken(`Bearer ${CHAT}`)).toBe(CHAT);
        expect(bearerToken(`  bearer\t${CHAT}  `)).toBe(CHAT);
        for (const header of [null, '', 'Bearer', 'Bearer   ', `Basic ${CHAT}`, `EZiL-Delegation ${CHAT}`, CHAT]) {
            expect(bearerToken(header), JSON.stringify(header)).toBeNull();
        }
    });
});

describe('cookieSessionUser', () => {
    const reader = (user: { id: string } | null, token: string | null) => ({
        auth: {
            getUser: async () => ({ data: { user: user as never } }),
            getSession: async () => ({ data: { session: token === null ? null : { access_token: token } } }),
        },
    });

    it('keeps the user of an ordinary session', async () => {
        await expect(cookieSessionUser(reader(ALICE, SESSION))).resolves.toBe(ALICE);
    });

    it('refuses a session cookie that holds an OAuth client token', async () => {
        await expect(cookieSessionUser(reader(ALICE, CHAT))).resolves.toBeNull();
    });

    it('refuses a user whose session token cannot be read', async () => {
        await expect(cookieSessionUser(reader(ALICE, null))).resolves.toBeNull();
        await expect(cookieSessionUser(reader(ALICE, 'opaque'))).resolves.toBeNull();
    });

    it('is null with no user, without reading the session', async () => {
        const getSession = vi.fn();
        await expect(cookieSessionUser({ auth: { getUser: async () => ({ data: { user: null } }), getSession } })).resolves.toBeNull();
        expect(getSession).not.toHaveBeenCalled();
    });
});

describe('OS API refuses Chat OAuth client tokens (createTRPCContext → protectedProcedure)', () => {
    it('an ordinary bearer session token reaches the procedure', async () => {
        await expect(call(new Headers({ authorization: `Bearer ${SESSION}` }))).resolves.toBe(ALICE.id);
    });

    it('a Chat OAuth bearer is UNAUTHORIZED, and GoTrue is never asked', async () => {
        await expect(call(new Headers({ authorization: `Bearer ${CHAT}` }))).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(h.getUserCalls).toEqual([]);
    });

    it('a Chat OAuth bearer never falls back to a valid cookie session in the same request', async () => {
        h.cookieUser = ALICE;
        h.sessionToken = SESSION;
        const ctx = await createTRPCContext({ headers: new Headers({ authorization: `Bearer ${CHAT}` }) });
        expect(ctx.user).toBeNull();
    });

    it('an ordinary cookie session reaches the procedure', async () => {
        h.cookieUser = ALICE;
        h.sessionToken = SESSION;
        await expect(call(new Headers())).resolves.toBe(ALICE.id);
    });

    it('a session cookie forged from a Chat OAuth token is UNAUTHORIZED', async () => {
        h.cookieUser = ALICE;
        h.sessionToken = CHAT;
        const error = await call(new Headers()).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(TRPCError);
        expect(error).toMatchObject({ code: 'UNAUTHORIZED' });
    });
});
