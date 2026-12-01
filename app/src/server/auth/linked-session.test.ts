import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('server-only', () => ({}));
// L6: the minting module must never reach a request's cookies. Importing either of these fails this whole file.
vi.mock('next/headers', () => { throw new Error('linked-session must not import next/headers'); });
vi.mock('@/utils/supabase/server', () => { throw new Error('linked-session must not import the SSR client'); });

const h = vi.hoisted(() => ({
    impl: null as null | ((url: string, key: string, options: unknown) => unknown),
    createClient: undefined as unknown as Mock<(url: string, key: string, options: unknown) => unknown>,
}));
vi.mock('@supabase/supabase-js', async (original) => {
    const actual = await original<typeof import('@supabase/supabase-js')>();
    h.createClient = vi.fn((url: string, key: string, options: unknown) =>
        h.impl ? h.impl(url, key, options) : actual.createClient(url, key, options as never));
    return { ...actual, createClient: h.createClient };
});

import { mintLinkedAccessToken, redeemLinkedSession, type Redeemer } from './linked-session';

const account = { userId: '00000000-0000-4000-8000-0000000000a1', email: 'builder@example.test', sub: 'auth0|builder' };
const ACCESS = 'access-token-sentinel';
const REFRESH = 'refresh-token-sentinel';
const OTP = 'otp-hash-sentinel';
const linkUser = { id: account.userId, app_metadata: { auth0_sub: account.sub } };

/**
 * Every console line written while the REAL minting code runs (both suites, success and failure paths): no token, OTP,
 * email or subject may ever reach one. The bridge's browser sign-in redeems through the same code.
 */
const logged: string[] = [];
const consoleSpies: { mockRestore(): void }[] = [];
beforeEach(() => {
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        consoleSpies.push(vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
            logged.push(args.map(arg => (typeof arg === 'string' ? arg : arg instanceof Error ? `${arg.message} ${arg.stack}` : JSON.stringify(arg))).join(' '));
        }));
    }
});
afterEach(() => {
    const all = logged.join('\n');
    for (const secret of [ACCESS, REFRESH, OTP, account.email, account.sub]) expect(all).not.toContain(secret);
    logged.length = 0;
    // Only these spies: the hoisted createClient mock stays in place for the whole file.
    for (const spy of consoleSpies.splice(0)) spy.mockRestore();
});

function stubs() {
    const generateLink = vi.fn(async (_input: unknown) => ({ data: { user: linkUser, properties: { hashed_token: OTP } }, error: null }));
    const verifyOtp = vi.fn(async (_input: unknown) => ({
        data: { user: { id: account.userId }, session: { access_token: ACCESS, refresh_token: REFRESH, user: { id: account.userId } } }, error: null }));
    const signOut = vi.fn(async (_input: unknown) => ({ error: null as unknown }));
    /** The ephemeral client's revocation by token (`auth.admin.signOut(jwt, scope)`). */
    const revoke = vi.fn(async (_jwt: string, _scope?: string) => ({ data: null, error: null as unknown }));
    const redeemer = { auth: { verifyOtp, signOut } } as unknown as Redeemer;
    const redeem = vi.fn(async () => redeemer);
    return { admin: { generateLink } as never, generateLink, verifyOtp, signOut, revoke, redeem };
}

describe('redeemLinkedSession (the bridge\'s magic-link mint, moved as is)', () => {
    it('L1: one magic link for the email, redeemed once only after its guards pass, by the token hash', async () => {
        const s = stubs();
        const session = await redeemLinkedSession(s.admin, s.redeem, account);
        expect(session.access_token).toBe(ACCESS);
        expect(s.generateLink).toHaveBeenCalledExactlyOnceWith({ type: 'magiclink', email: account.email });
        expect(s.redeem).toHaveBeenCalledOnce();
        expect(s.generateLink.mock.invocationCallOrder[0]).toBeLessThan(s.redeem.mock.invocationCallOrder[0]!);
        expect(s.verifyOtp).toHaveBeenCalledExactlyOnceWith({ type: 'magiclink', token_hash: OTP });
        expect(s.signOut).not.toHaveBeenCalled();
    });

    it.each([
        ['an error result', { data: { user: linkUser, properties: { hashed_token: OTP } }, error: { message: 'provider detail' } }],
        ['no hashed token', { data: { user: linkUser, properties: {} }, error: null }],
        ['no data', { data: null, error: null }],
        ['another user', { data: { user: { ...linkUser, id: 'someone-else' }, properties: { hashed_token: OTP } }, error: null }],
        ['another subject', { data: { user: { ...linkUser, app_metadata: { auth0_sub: 'auth0|other' } }, properties: { hashed_token: OTP } }, error: null }],
    ])('L2: %s is session_failed and never redeemed', async (_name, answer) => {
        const s = stubs();
        s.generateLink.mockResolvedValue(answer as never);
        await expect(redeemLinkedSession(s.admin, s.redeem, account)).rejects.toMatchObject({ code: 'session_failed', message: 'session_failed' });
        expect(s.redeem).not.toHaveBeenCalled();
        expect(s.verifyOtp).not.toHaveBeenCalled();
    });

    it.each([
        ['an error', { data: { user: null, session: null }, error: { message: 'secret' } }],
        ['no session', { data: { user: { id: account.userId }, session: null }, error: null }],
        ['another user', { data: { user: { id: 'other' }, session: { access_token: ACCESS } }, error: null }],
    ])('L3: a redemption with %s is signed out locally once, then session_failed', async (_name, result) => {
        const s = stubs();
        s.verifyOtp.mockResolvedValue(result as never);
        await expect(redeemLinkedSession(s.admin, s.redeem, account)).rejects.toMatchObject({ code: 'session_failed' });
        expect(s.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
    });
});

describe('mintLinkedAccessToken (the profile route\'s cookie-less mint)', () => {
    let s: ReturnType<typeof stubs>;
    let fetchSpy: ReturnType<typeof vi.fn>;
    beforeEach(() => {
        s = stubs();
        vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://supabase.example');
        vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key');
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
        h.impl = (_url, key) => key === 'service-key'
            ? { auth: { admin: { generateLink: s.generateLink } } }
            : { auth: { verifyOtp: s.verifyOtp, signOut: s.signOut, admin: { signOut: s.revoke } } };
        fetchSpy = vi.fn(async () => { throw new Error('no network in this test'); });
        vi.stubGlobal('fetch', fetchSpy);
    });
    afterEach(() => {
        h.impl = null;
        h.createClient.mockClear();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('L4: redeems on an anon-key client with nothing persisted and no cookies, and revokes locally before returning', async () => {
        const result = await mintLinkedAccessToken(account);
        expect(result).toEqual({ accessToken: ACCESS, revoked: true });
        expect(JSON.stringify(result)).not.toContain(REFRESH);
        expect(JSON.stringify(result)).not.toContain(OTP);
        const anon = h.createClient.mock.calls.filter(([, key]) => key === 'anon-key');
        expect(anon).toHaveLength(1);
        const [url, , options] = anon[0] as [string, string, { auth: Record<string, unknown>; global: { fetch: unknown }; cookies?: unknown }];
        expect(url).toBe('https://supabase.example');
        expect(options.auth).toEqual({ persistSession: false, autoRefreshToken: false, detectSessionInUrl: false });
        expect(options).not.toHaveProperty('cookies');
        expect(Object.keys(options).sort()).toEqual(['auth', 'global']);
        expect(typeof options.global.fetch).toBe('function');
        expect(h.createClient.mock.calls.filter(([, key]) => key === 'service-key')).toHaveLength(1);
        // This session only (its own token), the literal local scope, after the redemption.
        expect(s.revoke).toHaveBeenCalledExactlyOnceWith(ACCESS, 'local');
        expect(s.signOut).not.toHaveBeenCalled();
        expect(s.verifyOtp.mock.invocationCallOrder[0]).toBeLessThan(s.revoke.mock.invocationCallOrder[0]!);
    });

    it('L5: a revoke that errors or throws once is tried again for the same session; failing twice returns the token marked not revoked', async () => {
        s.revoke.mockResolvedValueOnce({ data: null, error: { message: 'x', status: 500 } });
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: true });
        expect(s.revoke.mock.calls).toEqual([[ACCESS, 'local'], [ACCESS, 'local']]);
        s.revoke.mockClear();
        s.revoke.mockRejectedValueOnce(new Error('network'));
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: true });
        expect(s.revoke).toHaveBeenCalledTimes(2);
        s.revoke.mockClear();
        s.revoke.mockResolvedValueOnce({ data: null, error: { message: 'x', status: 502 } }).mockRejectedValueOnce(new Error(`network ${OTP}`));
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: false });
        expect(s.revoke.mock.calls).toEqual([[ACCESS, 'local'], [ACCESS, 'local']]);
        // A session or user already gone counts as revoked, as auth-js reads a logout.
        for (const status of [401, 403, 404]) {
            s.revoke.mockClear();
            s.revoke.mockResolvedValueOnce({ data: null, error: { message: 'gone', status } });
            expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: true });
            expect(s.revoke).toHaveBeenCalledOnce();
        }
        expect(s.signOut).not.toHaveBeenCalled();
    });

    it('L7: with the real supabase-js, a logout that fails once is sent again for the same session (by its token, local scope)', async () => {
        h.impl = null;
        const logouts: { url: string; auth: string | null }[] = [];
        const answers: number[] = [];
        fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            const headers = new Headers(init?.headers);
            if (url.endsWith('/auth/v1/admin/generate_link')) {
                return Response.json({ ...linkUser, email: account.email, action_link: 'https://x', email_otp: '000000', hashed_token: OTP,
                    redirect_to: 'https://x', verification_type: 'magiclink' });
            }
            if (url.endsWith('/auth/v1/verify')) {
                return Response.json({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'bearer', expires_in: 3600,
                    expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: account.userId, aud: 'authenticated', app_metadata: {}, user_metadata: {} } });
            }
            if (url.includes('/auth/v1/logout')) {
                logouts.push({ url, auth: headers.get('authorization') });
                const status = answers.shift() ?? 204;
                return status === 204 ? new Response(null, { status }) : Response.json({ code: status, msg: 'unavailable' }, { status });
            }
            throw new Error(`unexpected request ${url}`);
        });
        answers.push(503);
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: true });
        expect(logouts).toEqual([
            { url: 'https://supabase.example/auth/v1/logout?scope=local', auth: `Bearer ${ACCESS}` },
            { url: 'https://supabase.example/auth/v1/logout?scope=local', auth: `Bearer ${ACCESS}` },
        ]);
        logouts.length = 0;
        answers.push(503, 500);
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: false });
        expect(logouts).toHaveLength(2);
    });

    it('L8: a refused link is session_failed and never reaches verifyOtp', async () => {
        s.generateLink.mockResolvedValue({ data: { user: { ...linkUser, id: 'other' }, properties: { hashed_token: OTP } }, error: null } as never);
        await expect(mintLinkedAccessToken(account)).rejects.toMatchObject({ code: 'session_failed' });
        expect(s.verifyOtp).not.toHaveBeenCalled();
    });

    it.each(['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL'])(
        'L6: without %s it is session_failed before any request (real supabase-js)', async key => {
            h.impl = null;
            vi.stubEnv(key, '');
            await expect(mintLinkedAccessToken(account)).rejects.toMatchObject({ code: 'session_failed' });
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(h.createClient.mock.calls.filter(([, k]) => k === 'anon-key')).toHaveLength(0);
        });
});
