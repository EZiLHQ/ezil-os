/**
 * `/oauth/consent` (page) and `POST /oauth/consent/decision` (route): default off, the existing sign-in for a
 * visitor without a session, the explicit account / app / redirect URI / scopes, and Approve / Deny as plain 303s.
 * The rules themselves are `server/auth/oauth-consent.test.ts`; here only Supabase Auth is stubbed.
 */
import type { User } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    user: null as unknown,
    details: null as unknown,
    decision: null as unknown,
    clients: 0,
    calls: [] as string[],
    order: [] as string[],
}));
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({
    notFound: () => {
        h.order.push('notFound');
        throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' });
    },
    redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }); },
}));
vi.mock('@/utils/supabase/server', () => ({
    createClient: async () => {
        h.clients += 1;
        return {
            auth: {
                getUser: async () => ({ data: { user: h.user }, error: null }),
                oauth: {
                    getAuthorizationDetails: async (id: string) => { h.calls.push(`details:${id}`); return { data: h.details, error: null }; },
                    approveAuthorization: async (id: string) => { h.calls.push(`approve:${id}`); return { data: h.decision, error: null }; },
                    denyAuthorization: async (id: string) => { h.calls.push(`deny:${id}`); return { data: h.decision, error: null }; },
                },
            },
        };
    },
}));

import ConsentPage from './page';
import { POST } from './decision/route';

const ID = 'AbC123_-xyz';
const ALICE = {
    id: '0a1b2c3d-0000-4000-8000-00000000a11c', email: 'alice@example.com', aud: 'authenticated',
    app_metadata: { ezil_role: 'creator' }, user_metadata: {}, created_at: '',
} as User;
const CALLBACK = 'https://chat.ezil.work/auth/callback';
const DETAILS = {
    authorization_id: ID, redirect_uri: CALLBACK, scope: 'openid email',
    client: { id: '9f1c6c1e-0000-4000-8000-00000000c4a7', name: 'EZiL Chat', uri: 'https://evil-site.example', logo_uri: 'https://evil.example/logo.png' },
    user: { id: ALICE.id, email: ALICE.email },
};

async function page(params: Record<string, string | string[]>): Promise<string> {
    return renderToStaticMarkup(await ConsentPage({ searchParams: Promise.resolve(params) }));
}
async function pageError(params: Record<string, string | string[]>): Promise<Error & { url?: string; digest?: string }> {
    return page(params).then(() => { throw new Error('rendered'); }, (error: Error) => error);
}

function post(fields: [string, string][], headers: Record<string, string> = {}): Promise<Response> {
    const body = new URLSearchParams(fields);
    return POST(new NextRequest('https://os.ezil.work/oauth/consent/decision', {
        method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    }));
}

const location = (response: Response) => response.headers.get('location');
const decide = (decision: string, account = ALICE.id) => post([['authorization_id', ID], ['account', account], ['decision', decision]]);

beforeEach(() => {
    vi.stubEnv('EZIL_OAUTH_CONSENT_ENABLED', 'true');
    vi.stubEnv('EZIL_OAUTH_CONSENT_CLIENT_ID', DETAILS.client.id);
    vi.stubEnv('EZIL_OAUTH_CONSENT_REDIRECT_URI', CALLBACK);
    h.user = ALICE; h.details = DETAILS; h.decision = null; h.clients = 0; h.calls = []; h.order = [];
});
afterEach(() => vi.unstubAllEnvs());

describe('missing or invalid stage config: fail closed', () => {
    it.each([
        ['no client id', 'EZIL_OAUTH_CONSENT_CLIENT_ID', undefined],
        ['a client id that is not a UUID', 'EZIL_OAUTH_CONSENT_CLIENT_ID', 'ezil-chat'],
        ['no callback', 'EZIL_OAUTH_CONSENT_REDIRECT_URI', undefined],
        ['another callback', 'EZIL_OAUTH_CONSENT_REDIRECT_URI', 'https://evil.example/auth/callback'],
        ['a wildcard callback', 'EZIL_OAUTH_CONSENT_REDIRECT_URI', 'https://*.ezil.work/auth/callback'],
    ])('with %s, the page and the decision POST are 404 and no Supabase client is built', async (_label, name, value) => {
        vi.stubEnv(name, value as string);
        if (value === undefined) delete process.env[name];
        expect((await pageError({ authorization_id: ID })).message).toBe('NEXT_NOT_FOUND');
        expect((await decide('approve')).status).toBe(404);
        expect(h.clients).toBe(0);
        expect(h.calls).toEqual([]);
    });
});

describe('repeat sign-in: GoTrue prior consent', () => {
    it('the signed-in owner goes straight back to Chat\'s exact callback with GoTrue\'s code and state', async () => {
        h.details = { redirect_url: `${CALLBACK}?code=c0de-2&state=s8` };
        const error = await pageError({ authorization_id: ID });
        expect(error.message).toBe('NEXT_REDIRECT');
        expect(error.url).toBe(`${CALLBACK}?code=c0de-2&state=s8`);
        expect(h.calls).toEqual([`details:${ID}`]);
    });

    it.each([
        ['another host', 'https://evil.example/auth/callback?code=c&state=s'],
        ['an extra parameter', `${CALLBACK}?code=c&state=s&next=/x`],
        ['a fragment', `${CALLBACK}?code=c&state=s#x`],
    ])('a prior-consent redirect to %s is shown as a refusal, never followed', async (_label, redirect_url) => {
        h.details = { redirect_url };
        const html = await page({ authorization_id: ID });
        expect(html).toContain('data-consent-refusal="not_allowed"');
        expect(html).not.toContain('evil.example');
    });

    it('without a session the prior consent is not followed: the existing sign-in first', async () => {
        h.user = null;
        h.details = { redirect_url: `${CALLBACK}?code=c&state=s` };
        expect((await pageError({ authorization_id: ID })).url).toMatch(/^\/login\?returnUrl=/);
        expect(h.calls).toEqual([]);
    });
});

describe('default off: fail closed', () => {
    it.each([['unset', undefined], ['empty', ''], ['false', 'false'], ['1', '1'], ['TRUE', 'TRUE'], [' true', ' true']])(
        'with EZIL_OAUTH_CONSENT_ENABLED %s the page is a 404 and no Supabase client is built', async (_label, value) => {
            vi.stubEnv('EZIL_OAUTH_CONSENT_ENABLED', value as string);
            if (value === undefined) delete process.env.EZIL_OAUTH_CONSENT_ENABLED;
            const error = await pageError({ authorization_id: ID });
            expect(error.message).toBe('NEXT_NOT_FOUND');
            expect(h.clients).toBe(0);
        });

    it.each([['unset', undefined], ['false', 'false'], ['1', '1'], ['TRUE', 'TRUE']])(
        'with EZIL_OAUTH_CONSENT_ENABLED %s the decision POST is a 404 and nothing is approved', async (_label, value) => {
            vi.stubEnv('EZIL_OAUTH_CONSENT_ENABLED', value as string);
            if (value === undefined) delete process.env.EZIL_OAUTH_CONSENT_ENABLED;
            const response = await decide('approve');
            expect(response.status).toBe(404);
            expect(location(response)).toBeNull();
            expect(h.clients).toBe(0);
            expect(h.calls).toEqual([]);
        });
});

describe('the page stays dynamic, so the runtime stage config decides', () => {
    // `next build` prerenders a page that never reads the request, with the stage config unset at build time: a
    // page that answered notFound() before awaiting searchParams shipped as a permanent static 404 (`○`), and
    // setting the config at runtime could never turn it on. Next hands a prerender a searchParams promise whose
    // `then` marks the route dynamic; a non-native thenable makes `await` look `then` up the same way.
    it.each([['unset', undefined], ['false', 'false']])(
        'with EZIL_OAUTH_CONSENT_ENABLED %s the request is read before the 404', async (_label, value) => {
            vi.stubEnv('EZIL_OAUTH_CONSENT_ENABLED', value as string);
            if (value === undefined) delete process.env.EZIL_OAUTH_CONSENT_ENABLED;
            const searchParams = {
                then(resolve: (params: Record<string, string>) => void) {
                    h.order.push('searchParams');
                    resolve({ authorization_id: ID });
                },
            } as unknown as Promise<Record<string, string>>;
            const error = await ConsentPage({ searchParams }).then(() => null, (e: Error) => e);
            expect(error?.message).toBe('NEXT_NOT_FOUND');
            expect(h.order).toEqual(['searchParams', 'notFound']);
            expect(h.clients).toBe(0);
        });
});

describe('a visitor without a session', () => {
    it('is sent to the existing /login, returning to this exact consent URL — no sign-up, nothing asked of GoTrue', async () => {
        h.user = null;
        const error = await pageError({ authorization_id: ID });
        expect(error.message).toBe('NEXT_REDIRECT');
        expect(error.url).toBe(`/login?returnUrl=${encodeURIComponent(`/oauth/consent?authorization_id=${ID}`)}`);
        expect(error.url).not.toMatch(/signup|sign-up|register|screen_hint/i);
        expect(h.calls).toEqual([]);
    });

    it('a decision POST without a session goes to the same sign-in (303), never back to the POST', async () => {
        h.user = null;
        const response = await decide('approve');
        expect(response.status).toBe(303);
        expect(location(response)).toBe(`https://os.ezil.work/login?returnUrl=${encodeURIComponent(`/oauth/consent?authorization_id=${ID}`)}`);
        expect(h.calls).toEqual([]);
    });

    it('a malformed id is refused on the page instead of being carried into a sign-in', async () => {
        h.user = null;
        const html = await page({ authorization_id: '../user' });
        expect(html).toContain('data-consent-refusal="invalid_request"');
        expect(html).not.toContain('/auth/signout');
    });
});

describe('the consent page', () => {
    it('shows the signed-in account, the app name and id, the redirect URI, the scopes, and Approve / Deny', async () => {
        const html = await page({ authorization_id: ID });
        const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        expect(text).toContain('EZiL Chat wants to know who you are');
        expect(html).toContain('<strong data-consent-account="true">alice@example.com</strong>');
        expect(html).toContain('data-consent-app-id="true">9f1c6c1e-0000-4000-8000-00000000c4a7<');
        expect(html).toContain('data-consent-redirect="true"><span class="ezil-consent-origin">https://chat.ezil.work</span>/auth/callback</p>');
        expect([...html.matchAll(/data-consent-scope="([^"]+)"/g)].map(m => m[1])).toEqual(['openid', 'email']);
        expect(text).toContain('See your email address');
        // One form, posting to the decision route, with the id, the account it was shown for, and two explicit buttons.
        expect(html.match(/<form [^>]*action="\/oauth\/consent\/decision" method="post"/g)).toHaveLength(1);
        expect(html).toContain(`<input type="hidden" name="authorization_id" value="${ID}"/>`);
        expect(html).toContain(`<input type="hidden" name="account" value="${ALICE.id}"/>`);
        expect(html).toMatch(/<button type="submit" value="deny" class="ezil-consent-deny" name="decision">Deny<\/button>/);
        expect(html).toMatch(/<button type="submit" value="approve" class="ezil-consent-approve" name="decision">Approve<\/button>/);
        // Deny comes first in the form, so it is the default button.
        expect(html.indexOf('value="deny"')).toBeLessThan(html.indexOf('value="approve"'));
        // The app's own claims (logo, website) are never shown.
        expect(html).not.toContain('evil.example');
        expect(html).not.toContain('evil-site.example');
        expect(html).not.toContain('<img');
        expect(h.calls).toEqual([`details:${ID}`]);
    });

    it('escapes an app name instead of rendering it', async () => {
        h.details = { ...DETAILS, client: { ...DETAILS.client, name: '<img src=x onerror=alert(1)>' } };
        const html = await page({ authorization_id: ID });
        expect(html).not.toContain('<img src=x');
        expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    });

    it('a request for another account says so and offers a sign-out back to this request', async () => {
        h.details = { ...DETAILS, user: { id: '0a1b2c3d-0000-4000-8000-0000000000b0', email: 'bob@example.com' } };
        const html = await page({ authorization_id: ID });
        expect(html).toContain('data-consent-refusal="wrong_account"');
        expect(html).not.toContain('bob@example.com');
        expect(html).not.toContain('name="decision"');
        expect(html).toMatch(/<form [^>]*action="\/auth\/signout" method="post"/);
        expect(html).toContain(`value="/oauth/consent?authorization_id=${ID}"`);
    });

    it('an account without ezil_role cannot approve', async () => {
        h.user = { ...ALICE, app_metadata: {} };
        const html = await page({ authorization_id: ID });
        expect(html).toContain('data-consent-refusal="no_access"');
        expect(html).not.toContain('name="decision"');
        expect(h.calls).toEqual([]);
    });

    it('a returned error code shows its own text without asking GoTrue; an unknown one is ignored', async () => {
        const html = await page({ authorization_id: ID, error: 'not_saved' });
        expect(html).toContain('data-consent-refusal="not_saved"');
        expect(h.calls).toEqual([]);
        const other = await page({ authorization_id: ID, error: '<script>alert(1)</script>' });
        expect(other).not.toContain('<script>');
        expect(other).toContain('name="decision"');
    });

    it('a repeated authorization_id is not a request', async () => {
        const html = await page({ authorization_id: [ID, 'other'] });
        expect(html).toContain('data-consent-refusal="invalid_request"');
        expect(h.calls).toEqual([]);
    });
});

describe('POST /oauth/consent/decision', () => {
    it('Approve 303s to GoTrue\'s code redirect on the registered callback', async () => {
        h.decision = { redirect_url: `${CALLBACK}?code=c0de&state=s7` };
        const response = await decide('approve');
        expect(response.status).toBe(303);
        expect(location(response)).toBe(`${CALLBACK}?code=c0de&state=s7`);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('referrer-policy')).toBe('no-referrer');
        expect(h.calls).toEqual([`details:${ID}`, `approve:${ID}`]);
    });

    it('Deny 303s to GoTrue\'s access_denied redirect and approves nothing', async () => {
        h.decision = { redirect_url: `${CALLBACK}?error=access_denied&state=s7` };
        const response = await decide('deny');
        expect(location(response)).toBe(`${CALLBACK}?error=access_denied&state=s7`);
        expect(h.calls).toEqual([`details:${ID}`, `deny:${ID}`]);
    });

    it('a request for another client approves nothing', async () => {
        h.details = { ...DETAILS, client: { ...DETAILS.client, id: '5b0d7f2e-1111-4111-9111-00000000beef' } };
        const response = await decide('approve');
        expect(location(response)).toBe(`https://os.ezil.work/oauth/consent?authorization_id=${ID}&error=not_allowed`);
        expect(h.calls).toEqual([`details:${ID}`]);
    });

    it('a redirect GoTrue answers off the registered callback is not followed', async () => {
        h.decision = { redirect_url: 'https://evil.example/cb?code=c0de' };
        const response = await decide('approve');
        expect(location(response)).toBe(`https://os.ezil.work/oauth/consent?authorization_id=${ID}&error=not_saved`);
    });

    it('a form shown for another account approves nothing', async () => {
        const response = await decide('approve', '0a1b2c3d-0000-4000-8000-0000000000b0');
        expect(location(response)).toBe(`https://os.ezil.work/oauth/consent?authorization_id=${ID}&error=wrong_account`);
        expect(h.calls).toEqual([`details:${ID}`]);
    });

    it('another owner\'s request approves nothing', async () => {
        h.details = { ...DETAILS, user: { id: '0a1b2c3d-0000-4000-8000-0000000000b0', email: 'bob@example.com' } };
        const response = await decide('approve');
        expect(location(response)).toBe(`https://os.ezil.work/oauth/consent?authorization_id=${ID}&error=wrong_account`);
        expect(h.calls).toEqual([`details:${ID}`]);
    });

    it.each([
        ['a malformed id', [['authorization_id', '../user'], ['account', ALICE.id], ['decision', 'approve']]],
        ['no id', [['account', ALICE.id], ['decision', 'approve']]],
        ['a repeated id', [['authorization_id', ID], ['authorization_id', 'x'], ['account', ALICE.id], ['decision', 'approve']]],
    ])('%s goes back to the page as invalid_request, without building a client', async (_label, fields) => {
        const response = await post(fields as [string, string][]);
        expect(response.status).toBe(303);
        expect(location(response)).toBe('https://os.ezil.work/oauth/consent?error=invalid_request');
        expect(h.clients).toBe(0);
    });

    it.each([
        ['a repeated decision', [['authorization_id', ID], ['account', ALICE.id], ['decision', 'deny'], ['decision', 'approve']]],
        ['an unknown decision', [['authorization_id', ID], ['account', ALICE.id], ['decision', 'allow']]],
    ])('%s approves nothing', async (_label, fields) => {
        const response = await post(fields as [string, string][]);
        expect(location(response)).toBe(`https://os.ezil.work/oauth/consent?authorization_id=${ID}&error=invalid_request`);
        expect(h.calls).toEqual([]);
    });

    it('answers on the owned public origin even behind a forwarding proxy', async () => {
        const response = await post([['authorization_id', ID], ['account', ALICE.id], ['decision', 'allow']],
            { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' });
        expect(new URL(location(response)!).host).not.toBe('evil.example');
    });
});
