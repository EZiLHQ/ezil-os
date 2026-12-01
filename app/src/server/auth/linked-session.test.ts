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

function stubs() {
    const generateLink = vi.fn(async (_input: unknown) => ({ data: { user: linkUser, properties: { hashed_token: OTP } }, error: null }));
    const verifyOtp = vi.fn(async (_input: unknown) => ({
        data: { user: { id: account.userId }, session: { access_token: ACCESS, refresh_token: REFRESH, user: { id: account.userId } } }, error: null }));
    const signOut = vi.fn(async (_input: unknown) => ({ error: null as unknown }));
    const redeemer = { auth: { verifyOtp, signOut } } as unknown as Redeemer;
    const redeem = vi.fn(async () => redeemer);
    return { admin: { generateLink } as never, generateLink, verifyOtp, signOut, redeem };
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
            : { auth: { verifyOtp: s.verifyOtp, signOut: s.signOut } };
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
        // The literal local scope, after the redemption.
        expect(s.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
        expect(s.verifyOtp.mock.invocationCallOrder[0]).toBeLessThan(s.signOut.mock.invocationCallOrder[0]!);
    });

    it('L5: a revoke that errors or throws still returns the token, marked not revoked', async () => {
        s.signOut.mockResolvedValueOnce({ error: { message: 'x' } });
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: false });
        s.signOut.mockRejectedValueOnce(new Error('network'));
        expect(await mintLinkedAccessToken(account)).toEqual({ accessToken: ACCESS, revoked: false });
    });

    it('a refused link is session_failed and never reaches verifyOtp', async () => {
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
