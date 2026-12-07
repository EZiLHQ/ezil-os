/**
 * `GET|POST /auth/qa/password`: a 404 unless the exact config and the os-staging public origin hold (decided before
 * the query or body is read), a plain form with no script, and 303s to exactly the consent page or back to the form
 * with one fixed code. The rules themselves are `server/auth/qa-password-consent.test.ts`; here only the SSR client is
 * stubbed at the module boundary, as in `oauth/consent/consent-page.test.ts`.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    clients: 0,
    signIn: [] as unknown[],
    signOut: [] as unknown[],
    signInError: null as unknown,
    user: null as unknown,
    /** `@/env`'s NEXT_PUBLIC_SUPABASE_URL: the issuer inlined into the image at build time. */
    builtIssuer: 'https://13-203-99-168.sslip.io',
}));
vi.mock('server-only', () => ({}));
vi.mock('@/env', () => ({ env: { get NEXT_PUBLIC_SUPABASE_URL() { return h.builtIssuer; } } }));
vi.mock('@/utils/supabase/server', () => ({
    createClient: async () => {
        h.clients += 1;
        return {
            auth: {
                signInWithPassword: async (credentials: unknown) => { h.signIn.push(credentials); return { error: h.signInError }; },
                getUser: async () => ({ data: { user: h.user }, error: null }),
                signOut: async (options: unknown) => { h.signOut.push(options); return { error: null }; },
            },
        };
    },
}));

import { resetQaRateLimitForTests } from '@/server/auth/qa-password-consent';

import { DELETE, GET, OPTIONS, PATCH, POST, PUT } from './route';

const ID = 'AbC123_-xyz';
const ALICE = { id: '0a1b2c3d-0000-4000-8000-00000000a11c', email: 'qa-alice@example.com' };
const BOB = { id: '0a1b2c3d-0000-4000-8000-0000000000b0', email: 'qa-bob@example.com' };
const ENV = {
    EZIL_QA_PASSWORD_SIGNIN: 'enabled',
    EZIL_OAUTH_CONSENT_ENABLED: 'true',
    EZIL_OAUTH_CONSENT_CLIENT_ID: '9f1c6c1e-0000-4000-8000-00000000c4a7',
    EZIL_OAUTH_CONSENT_REDIRECT_URI: 'https://chat.ezil.work/auth/callback',
    NEXT_PUBLIC_SUPABASE_URL: 'https://13-203-99-168.sslip.io',
    EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS: `${ALICE.id}=${ALICE.email},${BOB.id}=${BOB.email}`,
};
const STAGE = 'https://os-staging.ezil.work';
const CONSENT = `${STAGE}/oauth/consent?authorization_id=${ID}`;
/** The app behind Caddy: a loopback request URL, the public origin in the forwarded headers. */
const LOOPBACK = 'http://127.0.0.1:3000/auth/qa/password';
const PROXIED = { host: '127.0.0.1:3000', 'x-forwarded-host': 'os-staging.ezil.work', 'x-forwarded-proto': 'https' };
const BROWSER = { ...PROXIED, 'sec-fetch-site': 'same-origin', origin: STAGE };

const get = (query: string, headers: Record<string, string> = PROXIED) => GET(new NextRequest(`${LOOPBACK}${query}`, { headers }));

function postRequest(fields: [string, string][], headers: Record<string, string> = BROWSER): NextRequest {
    return new NextRequest(LOOPBACK, {
        method: 'POST', body: new URLSearchParams(fields).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    });
}
const post = (fields: [string, string][], headers?: Record<string, string>) => POST(postRequest(fields, headers));
const signIn = (overrides: Record<string, string> = {}, headers?: Record<string, string>) =>
    post(Object.entries({ authorization_id: ID, email: ALICE.email, password: 'correct horse battery', ...overrides }), headers);
const location = (response: Response) => response.headers.get('location');
const refusal = (code: string, id: string | null = ID) =>
    id === null ? `${STAGE}/auth/qa/password?error=${code}` : `${STAGE}/auth/qa/password?authorization_id=${id}&error=${code}`;

function expectClosed(response: Response) {
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
}

/** Every method this file answers besides GET and POST (HEAD is Next's GET), each with a body it must never read. */
const OTHER_METHODS = { OPTIONS, PUT, PATCH, DELETE } as const;
function otherRequest(method: string, headers: Record<string, string>): NextRequest {
    return new NextRequest(LOOPBACK, {
        method, headers: { 'content-type': 'application/x-www-form-urlencoded', origin: STAGE, 'sec-fetch-site': 'same-origin', ...headers },
        body: new URLSearchParams([['authorization_id', ID], ['email', ALICE.email], ['password', 'x']]).toString(),
    });
}
async function expectOtherMethodsNotFound(headers: Record<string, string> = PROXIED) {
    for (const [method, handler] of Object.entries(OTHER_METHODS)) {
        const request = otherRequest(method, headers);
        const response = await handler(request);
        expect(response.status, method).toBe(404);
        expect(response.headers.get('allow'), method).toBeNull();
        expectClosed(response);
        expect(request.bodyUsed, method).toBe(false);
    }
}

beforeEach(() => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    resetQaRateLimitForTests();
    h.clients = 0; h.signIn = []; h.signOut = []; h.signInError = null; h.user = ALICE;
    h.builtIssuer = ENV.NEXT_PUBLIC_SUPABASE_URL;
});
afterEach(() => vi.unstubAllEnvs());

describe('off, or not exactly the stage: 404 before anything is read', () => {
    const unset = (name: string) => { vi.stubEnv(name, undefined as unknown as string); delete process.env[name]; };

    it.each([
        ['the flag unset', () => unset('EZIL_QA_PASSWORD_SIGNIN')],
        ['the flag true', () => vi.stubEnv('EZIL_QA_PASSWORD_SIGNIN', 'true')],
        ['consent off', () => vi.stubEnv('EZIL_OAUTH_CONSENT_ENABLED', 'false')],
        ['no consent client', () => unset('EZIL_OAUTH_CONSENT_CLIENT_ID')],
        ['the production issuer', () => vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.ezil.work')],
        ['one account', () => vi.stubEnv('EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email}`)],
        ['three accounts', () => vi.stubEnv('EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ENV.EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS},0a1b2c3d-0000-4000-8000-0000000000c0=qa-carol@example.com`)],
        ['🔴 an image built for the production issuer (runtime env still exactly staging)', () => { h.builtIssuer = 'https://db.ezil.work'; }],
        ['an image built for another preview issuer', () => { h.builtIssuer = 'https://13-203-99-169.sslip.io'; }],
    ])('with %s, every method is 404, the body is unread and no client is built', async (_label, change) => {
        change();
        const page = await get(`?authorization_id=${ID}`);
        expect(page.status).toBe(404);
        expectClosed(page);
        const request = postRequest([['authorization_id', ID], ['email', ALICE.email], ['password', 'x']]);
        const response = await POST(request);
        expect(response.status).toBe(404);
        expect(location(response)).toBeNull();
        expect(request.bodyUsed).toBe(false);
        await expectOtherMethodsNotFound();
        expect(h.clients).toBe(0);
    });

    it.each([
        ['production', { ...PROXIED, 'x-forwarded-host': 'os.ezil.work' }],
        ['production (os-prod)', { ...PROXIED, 'x-forwarded-host': 'os-prod.ezil.work' }],
        ['another host', { ...PROXIED, 'x-forwarded-host': 'evil.example' }],
        ['plain http', { ...PROXIED, 'x-forwarded-proto': 'http' }],
        ['the loopback listener itself', { host: '127.0.0.1:3000' }],
    ])('🔴 on %s, every method is 404 with the stage config fully set', async (_label, headers) => {
        expect((await get(`?authorization_id=${ID}`, headers as Record<string, string>)).status).toBe(404);
        const request = postRequest([['authorization_id', ID], ['email', ALICE.email], ['password', 'x']],
            { ...headers, 'sec-fetch-site': 'same-origin', origin: STAGE } as Record<string, string>);
        expect((await POST(request)).status).toBe(404);
        expect(request.bodyUsed).toBe(false);
        await expectOtherMethodsNotFound(headers as Record<string, string>);
        expect(h.clients).toBe(0);
    });
});

describe('on: methods other than GET and POST', () => {
    it('OPTIONS is a bare 204 with Allow and no CORS headers', async () => {
        const request = otherRequest('OPTIONS', { ...PROXIED, 'access-control-request-method': 'POST', origin: 'https://evil.example' });
        const response = await OPTIONS(request);
        expect(response.status).toBe(204);
        expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST');
        expect([...response.headers.keys()].filter(name => name.startsWith('access-control-'))).toEqual([]);
        expectClosed(response);
        expect(await response.text()).toBe('');
        expect(request.bodyUsed).toBe(false);
        expect(h.clients).toBe(0);
    });

    it.each(['PUT', 'PATCH', 'DELETE'] as const)('%s is 405 with Allow, reads no body and builds no client', async (method) => {
        const request = otherRequest(method, PROXIED);
        const response = await OTHER_METHODS[method](request);
        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST');
        expectClosed(response);
        expect(request.bodyUsed).toBe(false);
        expect(h.clients).toBe(0);
        expect(h.signIn).toEqual([]);
    });
});

describe('GET: a plain form with no script', () => {
    it('serves the form for a well-formed id: no script, no-store, noindex, no framing, no referrer', async () => {
        const response = await get(`?authorization_id=${ID}`);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expectClosed(response);
        expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
        expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        const html = await response.text();
        expect(html).not.toMatch(/<script|javascript:|\son[a-z]+=/i);
        expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
        expect(html).toContain('<meta name="referrer" content="no-referrer">');
        expect(html.match(/<form [^>]*>/g)).toEqual(['<form method="post" action="/auth/qa/password">']);
        expect(html).toContain(`<input type="hidden" name="authorization_id" value="${ID}">`);
        expect(html).toMatch(/<input type="email" name="email"/);
        expect(html).toMatch(/<input type="password" name="password"[^>]*maxlength="1024"/);
        expect(html).not.toContain('role="alert"');
        expect(h.clients).toBe(0);
    });

    it('shows a known error code with its own fixed text; anything else is not rendered', async () => {
        const known = await (await get(`?authorization_id=${ID}&error=wrong_account`)).text();
        expect(known).toContain('<p role="alert" data-qa-error="wrong_account">That sign-in belonged to a different account, so it was signed out.</p>');
        for (const query of ['&error=%3Cscript%3Ealert(1)%3C%2Fscript%3E', '&error=expired', '&error=not_allowed&error=rate_limited']) {
            const html = await (await get(`?authorization_id=${ID}${query}`)).text();
            expect(html, query).not.toContain('role="alert"');
            expect(html, query).not.toContain('<script');
        }
    });

    it.each([
        ['no id', ''],
        ['a repeated id', `?authorization_id=${ID}&authorization_id=${ID}`],
        ['a protocol-relative id', '?authorization_id=%2F%2Fevil.example'],
        ['an absolute URL', '?authorization_id=https%3A%2F%2Fevil.example'],
        ['an id carrying a parameter', `?authorization_id=${ID}%26next%3D%2F%2Fevil`],
        ['markup', '?authorization_id=%22%3E%3Cscript%3E'],
    ])('%s is a 404', async (_label, query) => {
        const response = await get(query);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe('Not Found');
    });
});

describe('POST: exactly the consent page on the stage origin, or back to the form', () => {
    it('the allowlisted account is signed in and sent (303) to exactly the consent page for that id', async () => {
        const response = await signIn();
        expect(response.status).toBe(303);
        expect(location(response)).toBe(CONSENT);
        expectClosed(response);
        expect(h.signIn).toEqual([{ email: ALICE.email, password: 'correct horse battery' }]);
        expect(h.signOut).toEqual([]);
    });

    it('the real browser POST from this no-referrer form (Sec-Fetch-Site same-origin, Origin serialized as null) works', async () => {
        // Fetch serializes Origin as `null` for a non-GET request under `Referrer-Policy: no-referrer`; proxy.ts and this
        // route both let `Sec-Fetch-Site: same-origin` decide.
        expect(location(await signIn({}, { ...PROXIED, 'sec-fetch-site': 'same-origin', origin: 'null' }))).toBe(CONSENT);
    });

    it('a browser POST with only an Origin header (no Sec-Fetch-Site) from the stage origin works too', async () => {
        expect(location(await signIn({}, { ...PROXIED, origin: STAGE }))).toBe(CONSENT);
    });

    it.each([
        ['returnUrl', '//evil.example'],
        ['next', 'https://evil.example/cb'],
        ['redirect_to', '/os'],
    ])('🔴 an extra %s field changes nothing: still exactly the consent page', async (name, value) => {
        expect(location(await signIn({ [name]: value }))).toBe(CONSENT);
    });

    it.each([
        ['cross-site', { ...PROXIED, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }],
        ['same-site', { ...PROXIED, 'sec-fetch-site': 'same-site', origin: 'https://evil.ezil.work' }],
        ['none', { ...PROXIED, 'sec-fetch-site': 'none' }],
        ['neither header', PROXIED],
        ['Origin null', { ...PROXIED, origin: 'null' }],
        ['another Origin', { ...PROXIED, origin: 'https://os.ezil.work' }],
    ])('🔴 a %s POST is not_allowed and never builds a client', async (_label, headers) => {
        const response = await signIn({}, headers as Record<string, string>);
        expect(response.status).toBe(303);
        expect(location(response)).toBe(refusal('not_allowed'));
        expect(h.clients).toBe(0);
    });

    it.each([
        ['a protocol-relative id', [['authorization_id', '//evil.example']]],
        ['an absolute URL', [['authorization_id', 'https://evil.example/cb']]],
        ['encoded slashes', [['authorization_id', '%2F%2Fevil.example']]],
        ['an id carrying a parameter', [['authorization_id', `${ID}&next=//evil.example`]]],
        ['a repeated id', [['authorization_id', ID], ['authorization_id', ID]]],
        ['two different ids', [['authorization_id', ID], ['authorization_id', 'Other123']]],
        ['no id', []],
    ])('🔴 %s is invalid_request, on the form path with no id, and never builds a client', async (_label, ids) => {
        const response = await post([...ids as [string, string][], ['email', ALICE.email], ['password', 'x']]);
        expect(response.status).toBe(303);
        expect(location(response)).toBe(refusal('invalid_request', null));
        expect(location(response)).not.toContain('evil');
        expect(h.clients).toBe(0);
    });

    it.each([
        ['no email', [['authorization_id', ID], ['password', 'x']]],
        ['a repeated email', [['authorization_id', ID], ['email', ALICE.email], ['email', ALICE.email], ['password', 'x']]],
        ['a repeated password', [['authorization_id', ID], ['email', ALICE.email], ['password', 'x'], ['password', 'y']]],
        ['an over-long password', [['authorization_id', ID], ['email', ALICE.email], ['password', 'p'.repeat(1025)]]],
    ])('%s is invalid_request back on the form', async (_label, fields) => {
        const response = await post(fields as [string, string][]);
        expect(location(response)).toBe(refusal('invalid_request'));
        expect(h.clients).toBe(0);
    });

    it('a body that is not a form is invalid_request', async () => {
        const request = new NextRequest(LOOPBACK, { method: 'POST', body: JSON.stringify({ authorization_id: ID }), headers: { ...BROWSER, 'content-type': 'application/json' } });
        expect(location(await POST(request))).toBe(refusal('invalid_request', null));
        expect(h.clients).toBe(0);
    });

    it('🔴 an address that is not allowlisted is not_allowed and never builds a client', async () => {
        expect(location(await signIn({ email: 'someone@example.com' }))).toBe(refusal('not_allowed'));
        expect(h.clients).toBe(0);
    });

    it('a GoTrue error is sign_in_failed; its text never reaches the Location', async () => {
        h.signInError = { message: 'Invalid login credentials <script>' };
        const response = await signIn();
        expect(location(response)).toBe(refusal('sign_in_failed'));
        expect(location(response)).not.toMatch(/Invalid|script/);
    });

    it('🔴 a session for another account is signed out locally and refused as wrong_account', async () => {
        h.user = BOB;
        expect(location(await signIn())).toBe(refusal('wrong_account'));
        expect(h.signOut).toEqual([{ scope: 'local' }]);
    });

    it('the sixth attempt for one account in 15 minutes is rate_limited and never builds a client', async () => {
        h.signInError = { message: 'bad password' };
        for (let i = 0; i < 5; i += 1) expect(location(await signIn())).toBe(refusal('sign_in_failed'));
        expect(location(await signIn())).toBe(refusal('rate_limited'));
        expect(h.clients).toBe(5);
    });

    it('every refusal lands on this form on the stage origin with one fixed code', async () => {
        const codes = new Set(['invalid_request', 'not_allowed', 'rate_limited', 'sign_in_failed', 'wrong_account']);
        const responses = [
            await signIn({ authorization_id: '//evil' }), await signIn({}, PROXIED), await signIn({ email: 'x@example.com' }),
        ];
        h.signInError = { message: 'nope' };
        responses.push(await signIn());
        h.signInError = null; h.user = BOB;
        responses.push(await signIn());
        for (const response of responses) {
            const url = new URL(location(response)!);
            expect(url.origin).toBe(STAGE);
            expect(url.pathname).toBe('/auth/qa/password');
            expect(url.searchParams.getAll('error')).toHaveLength(1);
            expect(codes.has(url.searchParams.get('error')!)).toBe(true);
        }
    });
});

describe('exports', () => {
    it('every method Next routes except HEAD (which Next answers with GET), plus the runtime flags', async () => {
        // A method left out would get Next's automatic answer (204 + Allow for OPTIONS, 405 otherwise), even when off.
        const route = await import('./route');
        expect(Object.keys(route).sort()).toEqual(['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'dynamic', 'runtime']);
        expect(route.dynamic).toBe('force-dynamic');
    });
});
