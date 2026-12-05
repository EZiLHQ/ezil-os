/**
 * The central OS session boundary (`proxy.ts` → `utils/supabase/middleware.ts`): an app's OAuth token (`client_id`,
 * EZiL Chat's after `/oauth/consent`) is never an OS credential on any page or route. A bearer carrying one is 401
 * before anything runs; a session cookie holding one is removed from the request every server-rendered page,
 * `createClient` and route handler reads, and expired in the response. Ordinary sessions, other cookies and other
 * routes' own bearers (cron secrets) pass exactly as before. Supabase SSR is stubbed: its `getSession` returns the
 * session the cookie holds, refreshing it when told to.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    token: null as string | null,
    refreshTo: null as string | null,
    getSession: 0,
}));
vi.mock('@/env', () => ({ env: { NEXT_PUBLIC_SUPABASE_URL: 'https://sb.example', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon' } }));
vi.mock('@supabase/ssr', () => ({
    createServerClient: (_url: string, _key: string, options: { cookies: { setAll(c: { name: string; value: string; options: object }[]): void } }) => ({
        auth: {
            getSession: async () => {
                h.getSession += 1;
                if (h.refreshTo !== null) {
                    // An expired access token: GoTrue refreshes it, and the refreshed session is written back.
                    options.cookies.setAll([{ name: '__Host-ezil-os-auth', value: 'base64-refreshed', options: { path: '/' } }]);
                    return { data: { session: { access_token: h.refreshTo } }, error: null };
                }
                return { data: { session: h.token === null ? null : { access_token: h.token } }, error: null };
            },
        },
    }),
}));

import { proxy } from './proxy';

const jwt = (claims: Record<string, unknown>) =>
    `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const SUB = '0a1b2c3d-0000-4000-8000-00000000a11c';
const SESSION = jwt({ sub: SUB, role: 'authenticated', session_id: 's1' });
const CHAT = jwt({ sub: SUB, role: 'authenticated', client_id: '9f1c6c1e-0000-4000-8000-00000000c4a7' });

const AUTH_COOKIES = '__Host-ezil-os-auth.0=base64-part0; __Host-ezil-os-auth.1=base64-part1';
const OTHER_COOKIE = '__Host-ezil-login-return=L29z';

function get(path: string, headers: Record<string, string> = {}) {
    return new NextRequest(`https://os.ezil.work${path}`, { headers: { 'x-forwarded-proto': 'https', ...headers } });
}
/** The `Cookie` header the proxy forwards to the page or route (Next's override headers). */
function forwardedCookie(response: Response): string | null {
    const overridden = response.headers.get('x-middleware-override-headers')?.split(',') ?? [];
    return overridden.includes('cookie') ? response.headers.get('x-middleware-request-cookie') : null;
}
const expired = (response: Response) => response.headers.getSetCookie().filter(c => /Max-Age=0/i.test(c)).map(c => c.split('=')[0]);

beforeEach(() => { h.token = null; h.refreshTo = null; h.getSession = 0; });

describe('bearer: Chat OAuth tokens are refused on every page and route', () => {
    it.each(['/computers', '/os', '/admin/telemetry', '/api/trpc/computer.list', '/api/shell/session', '/billing/return'])(
        'a Chat OAuth bearer on %s is 401 before any session is read', async path => {
            const response = await proxy(get(path, { authorization: `Bearer ${CHAT}` }));
            expect(response.status).toBe(401);
            expect(await response.json()).toEqual({ error: 'oauth_client_token_refused' });
            expect(h.getSession).toBe(0);
        });

    it.each([
        ['an ordinary session token (sdk/, mcp/)', `Bearer ${SESSION}`],
        ['a cron secret', 'Bearer not-a-jwt-cron-secret'],
        ['an HMAC value with dots', 'Bearer t=1.v1=abc.def'],
        ['another scheme', `EZiL-Delegation ${CHAT}`],
    ])('%s passes through to its own checks', async (_label, authorization) => {
        const response = await proxy(get('/api/trpc/computer.list', { authorization }));
        expect(response.status).not.toBe(401);
        expect(h.getSession).toBe(1);
    });
});

describe('cookie: a session cookie holding a Chat OAuth token never reaches a page or route', () => {
    it.each(['/computers', '/os', '/admin/feedback', '/api/trpc/computer.list', '/api/admin/feedback/screenshot'])(
        'on %s the auth cookies are removed from the forwarded request and expired; other cookies stay', async path => {
            h.token = CHAT;
            const response = await proxy(get(path, { cookie: `${AUTH_COOKIES}; ${OTHER_COOKIE}` }));
            expect(response.status).toBe(200);
            expect(forwardedCookie(response)).toBe(OTHER_COOKIE);
            expect(expired(response).sort()).toEqual(['__Host-ezil-os-auth.0', '__Host-ezil-os-auth.1']);
        });

    it('with no other cookie, the forwarded request carries no Cookie header at all', async () => {
        h.token = CHAT;
        const response = await proxy(get('/computers', { cookie: AUTH_COOKIES }));
        const overridden = response.headers.get('x-middleware-override-headers')?.split(',') ?? [];
        expect(overridden).not.toContain('cookie');
        expect(response.headers.get('x-middleware-request-cookie')).toBeNull();
    });

    it('a Chat session refreshed during the check is removed too, including the cookie the refresh just wrote', async () => {
        h.refreshTo = CHAT;
        const response = await proxy(get('/computers', { cookie: AUTH_COOKIES }));
        expect(forwardedCookie(response)).toBeNull();
        expect(expired(response).sort()).toEqual(['__Host-ezil-os-auth', '__Host-ezil-os-auth.0', '__Host-ezil-os-auth.1']);
        expect(response.headers.getSetCookie().some(c => c.includes('base64-refreshed'))).toBe(false);
    });

    it('a legacy library-default session cookie holding a Chat token is removed the same way', async () => {
        h.token = CHAT;
        const response = await proxy(get('/computers', { cookie: `sb-abcd-auth-token=base64-x; ${OTHER_COOKIE}` }));
        expect(forwardedCookie(response)).toBe(OTHER_COOKIE);
        expect(expired(response)).toContain('sb-abcd-auth-token');
    });
});

describe('ordinary sessions are unchanged', () => {
    it('an ordinary session cookie is forwarded as it came and nothing is expired', async () => {
        h.token = SESSION;
        const response = await proxy(get('/computers', { cookie: `${AUTH_COOKIES}; ${OTHER_COOKIE}` }));
        expect(response.status).toBe(200);
        expect(response.headers.get('x-middleware-request-cookie')).toBe(`${AUTH_COOKIES}; ${OTHER_COOKIE}`);
        expect(expired(response)).toEqual([]);
    });

    it('no session at all is unchanged', async () => {
        const response = await proxy(get('/login'));
        expect(response.status).toBe(200);
        expect(expired(response)).toEqual([]);
    });
});
