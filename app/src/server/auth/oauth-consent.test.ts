/**
 * `oauth-consent.ts`: what the consent page may show or follow, and what Approve / Deny may do. Supabase Auth is a
 * stub with GoTrue's documented answers (auth-js 2.111.0 `auth.oauth.*`; prior consent as GoTrue v2.197 `authorize.go`
 * answers it, `{ redirect_url }` only); every refusal is asserted to happen before any decision reaches it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { User } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
    CHAT_OAUTH_CALLBACK, CONSENT_REFUSALS, type ConsentClient, type ConsentConfig, callbackRedirect, consentSignInUrl,
    decideConsent, isConsentRefusal, loadConsent, readConsentConfig,
} from './oauth-consent';

const ID = 'AbC123_-xyz';
const CHAT_ID = '9f1c6c1e-0000-4000-8000-00000000c4a7';
const OTHER_CLIENT = '5b0d7f2e-1111-4111-9111-00000000beef';
const CONFIG: ConsentConfig = { clientId: CHAT_ID, redirectUri: CHAT_OAUTH_CALLBACK };
const ALICE = {
    id: '0a1b2c3d-0000-4000-8000-00000000a11c', email: 'alice@example.com', aud: 'authenticated',
    app_metadata: { ezil_role: 'creator', auth0_sub: 'auth0|alice' }, user_metadata: {}, created_at: '',
} as User;
const BOB_ID = '0a1b2c3d-0000-4000-8000-0000000000b0';
const CHAT = { id: CHAT_ID, name: 'EZiL Chat', uri: 'https://chat.ezil.work', logo_uri: '' };
const CALLBACK = 'https://chat.ezil.work/auth/callback';
const DETAILS = { authorization_id: ID, redirect_uri: CALLBACK, client: CHAT, user: { id: ALICE.id, email: ALICE.email }, scope: 'openid email' };
const PRIOR = { redirect_url: `${CALLBACK}?code=c0de-1&state=s7` };

type Stub = ConsentClient & { calls: { details: string[]; approve: unknown[][]; deny: unknown[][]; getUser: number } };

function stub(options: {
    user?: User | null; userError?: unknown; details?: unknown; detailsError?: unknown;
    decision?: unknown; decisionError?: unknown; throws?: 'getUser' | 'details' | 'decision';
} = {}): Stub {
    const calls: Stub['calls'] = { details: [], approve: [], deny: [], getUser: 0 };
    const user = options.user === undefined ? ALICE : options.user;
    const decision = (kind: 'approve' | 'deny') => async (id: string, opts: unknown) => {
        calls[kind].push([id, opts]);
        if (options.throws === 'decision') throw new Error('network');
        return options.decisionError
            ? { data: null, error: options.decisionError }
            : { data: options.decision ?? { redirect_url: `${CALLBACK}?${kind === 'approve' ? 'code=c0de' : 'error=access_denied'}&state=s7` }, error: null };
    };
    return {
        calls,
        auth: {
            getUser: async () => {
                calls.getUser += 1;
                if (options.throws === 'getUser') throw new Error('network');
                return options.userError ? { data: { user: null }, error: options.userError } : { data: { user }, error: null };
            },
            oauth: {
                getAuthorizationDetails: async (id: string) => {
                    calls.details.push(id);
                    if (options.throws === 'details') throw new Error('network');
                    return options.detailsError
                        ? { data: null, error: options.detailsError }
                        : { data: 'details' in options ? options.details : DETAILS, error: null };
                },
                approveAuthorization: decision('approve'),
                denyAuthorization: decision('deny'),
            },
        },
    };
}

const noDecision = (s: Stub) => {
    expect(s.calls.approve).toEqual([]);
    expect(s.calls.deny).toEqual([]);
};

describe('stage config: default off, fail closed', () => {
    const env = { EZIL_OAUTH_CONSENT_ENABLED: 'true', EZIL_OAUTH_CONSENT_CLIENT_ID: CHAT_ID, EZIL_OAUTH_CONSENT_REDIRECT_URI: CALLBACK };

    it('is on only with the flag exactly "true", a canonical client UUID and exactly the Chat callback', () => {
        expect(readConsentConfig(env)).toEqual({ clientId: CHAT_ID, redirectUri: CALLBACK });
        expect(CHAT_OAUTH_CALLBACK).toBe('https://chat.ezil.work/auth/callback');
    });

    it.each([undefined, '', 'false', '1', 'TRUE', 'True', ' true', 'true ', 'yes', 'on'])('flag %j: off', value => {
        expect(readConsentConfig({ ...env, EZIL_OAUTH_CONSENT_ENABLED: value })).toBeNull();
    });

    it.each([
        ['missing', undefined], ['empty', ''], ['not a UUID', 'chat'], ['upper case', CHAT_ID.toUpperCase()],
        ['braced', `{${CHAT_ID}}`], ['padded', ` ${CHAT_ID}`], ['the nil UUID', '00000000-0000-0000-0000-000000000000'],
        ['a bad variant', '9f1c6c1e-0000-4000-c000-00000000c4a7'], ['a list', `${CHAT_ID},${OTHER_CLIENT}`],
    ])('client id %s: off', (_label, value) => {
        expect(readConsentConfig({ ...env, EZIL_OAUTH_CONSENT_CLIENT_ID: value })).toBeNull();
    });

    it.each([
        ['missing', undefined], ['empty', ''], ['http', 'http://chat.ezil.work/auth/callback'], ['a trailing slash', `${CALLBACK}/`],
        ['another host', 'https://evil.example/auth/callback'], ['a subdomain', 'https://x.chat.ezil.work/auth/callback'],
        ['another path', 'https://chat.ezil.work/callback'], ['a query', `${CALLBACK}?x=1`], ['a wildcard', 'https://*.ezil.work/auth/callback'],
        ['upper case', 'https://CHAT.ezil.work/auth/callback'], ['padded', `${CALLBACK} `],
    ])('callback %s: off', (_label, value) => {
        expect(readConsentConfig({ ...env, EZIL_OAUTH_CONSENT_REDIRECT_URI: value })).toBeNull();
    });
});

describe('loadConsent — first-time consent: the explicit account, app, redirect URI and scopes', () => {
    it('shows the signed-in account, the configured app, the exact callback and labelled scopes', async () => {
        const s = stub();
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual({
            kind: 'consent',
            view: {
                authorizationId: ID,
                account: { id: ALICE.id, email: 'alice@example.com' },
                app: { id: CHAT_ID, name: 'EZiL Chat' },
                redirectUri: CALLBACK,
                scopes: [
                    { scope: 'openid', label: 'Confirm which EZiL account is yours' },
                    { scope: 'email', label: 'See your email address' },
                ],
            },
        });
        expect(s.calls.details).toEqual([ID]);
        noDecision(s);
    });

    it('accepts profile as the third and last allowed scope', async () => {
        const result = await loadConsent(stub({ details: { ...DETAILS, scope: 'openid email profile' } }), CONFIG, ID);
        expect(result.kind === 'consent' && result.view.scopes.map(s => s.scope)).toEqual(['openid', 'email', 'profile']);
    });
});

describe('loadConsent — exactly the configured Chat client and callback', () => {
    it.each([
        ['another client', { ...CHAT, id: OTHER_CLIENT }],
        ['the client id in upper case', { ...CHAT, id: CHAT_ID.toUpperCase() }],
        ['no client id', { ...CHAT, id: undefined }],
        ['a client named like Chat with another id', { ...CHAT, id: OTHER_CLIENT, name: 'EZiL Chat' }],
    ])('%s: not_allowed', async (_label, client) => {
        await expect(loadConsent(stub({ details: { ...DETAILS, client } }), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
    });

    it.each([
        ['http', 'http://chat.ezil.work/auth/callback'],
        ['another host', 'https://evil.example/auth/callback'],
        ['a lookalike host', 'https://chat.ezil.work.evil.example/auth/callback'],
        ['another path', 'https://chat.ezil.work/auth/callback2'],
        ['a trailing slash', `${CALLBACK}/`],
        ['a query', `${CALLBACK}?next=https://evil.example`],
        ['a fragment', `${CALLBACK}#x`],
        ['credentials', 'https://user:pass@chat.ezil.work/auth/callback'],
        ['a custom scheme', 'ezil-chat://callback'],
        ['relative', '/auth/callback'],
        ['missing', undefined],
    ])('a redirect URI with %s: not_allowed', async (_label, redirect_uri) => {
        await expect(loadConsent(stub({ details: { ...DETAILS, redirect_uri } }), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
    });
});

describe('loadConsent — the authorization id never steers the Auth request', () => {
    it.each([
        ['missing', null], ['empty', ''], ['an array', [ID]], ['a number', 42],
        ['traversal', '../user'], ['a nested path', `${ID}/consent`], ['percent-encoded', '%2e%2e%2fuser'], ['a dot', 'a.b'],
        ['a query', `${ID}?x=1`], ['a hash', `${ID}#x`], ['whitespace', `${ID} `], ['too long', 'a'.repeat(129)],
    ])('refuses %s without calling Supabase Auth', async (_label, value) => {
        const s = stub();
        await expect(loadConsent(s, CONFIG, value)).resolves.toEqual({ kind: 'refused', reason: 'invalid_request' });
        expect(s.calls.getUser).toBe(0);
        expect(s.calls.details).toEqual([]);
    });
});

describe('loadConsent — an existing signed-in OS identity only', () => {
    it.each([
        ['no session', { user: null }],
        ['a session Supabase Auth rejects', { userError: { message: 'invalid JWT' } }],
        ['Supabase Auth unreachable', { throws: 'getUser' as const }],
    ])('%s goes to the existing sign-in, returning to this exact consent URL; GoTrue is not asked', async (_label, options) => {
        const s = stub(options);
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual({ kind: 'sign_in', authorizationId: ID });
        expect(s.calls.details).toEqual([]);
    });

    it('the sign-in is the existing /login page (no sign-up route), returning to /oauth/consent?authorization_id=<id>', () => {
        const url = new URL(consentSignInUrl(ID), 'https://os.ezil.work');
        expect(url.pathname).toBe('/login');
        expect([...url.searchParams.keys()]).toEqual(['returnUrl']);
        expect(url.searchParams.get('returnUrl')).toBe(`/oauth/consent?authorization_id=${ID}`);
        expect(() => consentSignInUrl('../x')).toThrow();
    });
});

describe('loadConsent — same owner and ezil_role, fail closed', () => {
    it.each([
        ['no ezil_role', { ...ALICE, app_metadata: { auth0_sub: 'auth0|alice' } }],
        ['an empty ezil_role', { ...ALICE, app_metadata: { ezil_role: '' } }],
        ['a non-string ezil_role', { ...ALICE, app_metadata: { ezil_role: ['creator'] } }],
        ['a malformed ezil_role', { ...ALICE, app_metadata: { ezil_role: 'Creator; drop' } }],
        ['a suspended member', { ...ALICE, app_metadata: { ezil_role: 'creator', suspended: true } }],
        ['no app_metadata', { ...ALICE, app_metadata: undefined }],
        ['no email', { ...ALICE, email: undefined }],
    ])('%s: no_access, before GoTrue is asked', async (_label, user) => {
        const s = stub({ user: user as unknown as User });
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'no_access' });
        expect(s.calls.details).toEqual([]);
    });

    it('a request owned by another account (sub mismatch) is wrong_account', async () => {
        const s = stub({ details: { ...DETAILS, user: { id: BOB_ID, email: 'bob@example.com' } } });
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
    });

    it('details with no owner at all are wrong_account', async () => {
        const { user: _user, ...unowned } = DETAILS;
        await expect(loadConsent(stub({ details: unowned }), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
    });

    it('the same email on another id is still another owner', async () => {
        const s = stub({ details: { ...DETAILS, user: { id: BOB_ID, email: ALICE.email } } });
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
    });
});

describe('loadConsent — GoTrue answers it cannot vouch for', () => {
    it.each([
        ['an Auth error (unknown or expired id)', { detailsError: { message: 'not found', status: 404 } }],
        ['an unreachable Auth server', { throws: 'details' as const }],
        ['no data', { details: null }],
        ['details for another authorization id', { details: { ...DETAILS, authorization_id: 'other' } }],
        ['an empty object', { details: {} }],
        ['a redirect_url with other keys', { details: { ...PRIOR, client: CHAT } }],
    ])('%s: expired', async (_label, options) => {
        await expect(loadConsent(stub(options as never), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'expired' });
    });

    it.each([
        ['an unlisted scope', 'openid email phone'],
        ['an admin-looking scope', 'openid offline_access'],
        ['no scope', ''],
        ['a repeated scope', 'openid openid'],
        ['a prototype key', 'openid __proto__'],
        ['a non-string scope', ['openid']],
    ])('%s: not_allowed', async (_label, scope) => {
        await expect(loadConsent(stub({ details: { ...DETAILS, scope } }), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
    });

    it.each([
        ['no name', { ...CHAT, name: '' }],
        ['a blank name', { ...CHAT, name: '   ' }],
        ['a name with control characters', { ...CHAT, name: 'EZiL\u0000Chat' }],
        ['an overlong name', { ...CHAT, name: 'x'.repeat(101) }],
    ])('an app with %s: not_allowed', async (_label, client) => {
        await expect(loadConsent(stub({ details: { ...DETAILS, client } }), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
    });
});

describe('loadConsent — repeat sign-in: GoTrue prior consent ({ redirect_url } only)', () => {
    it('is followed for the signed-in owner as exactly the callback with one code and one state', async () => {
        const s = stub({ details: PRIOR });
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual({ kind: 'redirect', url: PRIOR.redirect_url, accountId: ALICE.id });
        expect(s.calls.getUser).toBe(1);
        noDecision(s);
    });

    it.each([
        ['no session', { user: null }, { kind: 'sign_in', authorizationId: ID }],
        ['no ezil_role', { user: { ...ALICE, app_metadata: {} } as User }, { kind: 'refused', reason: 'no_access' }],
        ['a suspended member', { user: { ...ALICE, app_metadata: { ezil_role: 'creator', suspended: true } } as User }, { kind: 'refused', reason: 'no_access' }],
    ])('is never followed with %s: the session is revalidated first and GoTrue is not asked', async (_label, options, expected) => {
        const s = stub({ ...options, details: PRIOR });
        await expect(loadConsent(s, CONFIG, ID)).resolves.toEqual(expected);
        expect(s.calls.details).toEqual([]);
    });

    it.each([
        ['another host', 'https://evil.example/auth/callback?code=c&state=s'],
        ['a lookalike host', 'https://chat.ezil.work.evil.example/auth/callback?code=c&state=s'],
        ['a subdomain', 'https://x.chat.ezil.work/auth/callback?code=c&state=s'],
        ['http', 'http://chat.ezil.work/auth/callback?code=c&state=s'],
        ['another path', 'https://chat.ezil.work/auth/callback/x?code=c&state=s'],
        ['a trailing slash', 'https://chat.ezil.work/auth/callback/?code=c&state=s'],
        ['a port', 'https://chat.ezil.work:8443/auth/callback?code=c&state=s'],
        ['credentials', 'https://u:p@chat.ezil.work/auth/callback?code=c&state=s'],
        ['a fragment', `${CALLBACK}?code=c&state=s#frag`],
        ['an empty fragment', `${CALLBACK}?code=c&state=s#`],
        ['an extra parameter', `${CALLBACK}?code=c&state=s&next=https://evil.example`],
        ['a repeated code', `${CALLBACK}?code=c&code=d&state=s`],
        ['a repeated state', `${CALLBACK}?code=c&state=s&state=t`],
        ['no state', `${CALLBACK}?code=c`],
        ['no code', `${CALLBACK}?state=s`],
        ['an empty code', `${CALLBACK}?code=&state=s`],
        ['an overlong code', `${CALLBACK}?code=${'c'.repeat(513)}&state=s`],
        ['an overlong state', `${CALLBACK}?code=c&state=${'s'.repeat(1025)}`],
        ['a code with a space', `${CALLBACK}?code=c%20d&state=s`],
        ['an error instead of a code', `${CALLBACK}?error=access_denied&state=s`],
        ['javascript', 'javascript:alert(1)'],
        ['relative', '/auth/callback?code=c&state=s'],
        ['padding', ` ${CALLBACK}?code=c&state=s`],
        ['a non-string', 42],
    ])('a prior-consent redirect to %s is not followed (not_allowed)', async (_label, redirect_url) => {
        await expect(loadConsent(stub({ details: { redirect_url } }), CONFIG, ID)).resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
    });
});

describe('callbackRedirect', () => {
    it('keeps exactly the callback with its parameters, in either order', () => {
        expect(callbackRedirect(`${CALLBACK}?state=s7&code=c0de`, CONFIG, 'code')).toBe(`${CALLBACK}?state=s7&code=c0de`);
        expect(callbackRedirect(`${CALLBACK}?error=access_denied&error_description=User+denied&state=s7`, CONFIG, 'denied'))
            .toBe(`${CALLBACK}?error=access_denied&error_description=User+denied&state=s7`);
    });

    it.each([
        ['another error', `${CALLBACK}?error=server_error&state=s`],
        ['a code on Deny', `${CALLBACK}?error=access_denied&code=c&state=s`],
        ['no state on Deny', `${CALLBACK}?error=access_denied`],
        ['an extra parameter on Deny', `${CALLBACK}?error=access_denied&state=s&x=1`],
    ])('refuses %s for a denial', (_label, url) => {
        expect(callbackRedirect(url, CONFIG, 'denied')).toBeNull();
    });
});

describe('decideConsent — explicit Approve and Deny', () => {
    it('Approve re-checks everything, approves without a browser redirect and returns GoTrue\'s code redirect', async () => {
        const s = stub();
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'approve')).resolves.toEqual({
            kind: 'redirect', url: `${CALLBACK}?code=c0de&state=s7`,
        });
        expect(s.calls.getUser).toBe(1);
        expect(s.calls.details).toEqual([ID]);
        expect(s.calls.approve).toEqual([[ID, { skipBrowserRedirect: true }]]);
        expect(s.calls.deny).toEqual([]);
    });

    it('Deny returns GoTrue\'s access_denied redirect and approves nothing', async () => {
        const s = stub();
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'deny')).resolves.toEqual({
            kind: 'redirect', url: `${CALLBACK}?error=access_denied&state=s7`,
        });
        expect(s.calls.deny).toEqual([[ID, { skipBrowserRedirect: true }]]);
        expect(s.calls.approve).toEqual([]);
    });

    it('Approve on a request GoTrue already approved (prior consent) follows the same exact callback, without a second approval', async () => {
        const s = stub({ details: PRIOR });
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'approve')).resolves.toEqual({ kind: 'redirect', url: PRIOR.redirect_url });
        noDecision(s);
    });

    it('Deny on a prior-consent request never forwards its code', async () => {
        const s = stub({ details: PRIOR });
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'deny')).resolves.toEqual({ kind: 'refused', reason: 'already_granted' });
        noDecision(s);
    });

    it('a prior-consent request for a form shown to another account is wrong_account', async () => {
        await expect(decideConsent(stub({ details: PRIOR }), CONFIG, ID, BOB_ID, 'approve')).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
    });

    it.each([
        ['an unknown decision', ID, ALICE.id, 'allow'],
        ['no decision', ID, ALICE.id, null],
        ['no account', ID, null, 'approve'],
        ['a bad id', '../user', ALICE.id, 'approve'],
    ])('%s is invalid_request, before Supabase Auth is asked', async (_label, id, account, decision) => {
        const s = stub();
        await expect(decideConsent(s, CONFIG, id, account, decision)).resolves.toEqual({ kind: 'refused', reason: 'invalid_request' });
        expect(s.calls.getUser).toBe(0);
        noDecision(s);
    });

    it('a form shown for another account (the session changed since) is wrong_account', async () => {
        const s = stub();
        await expect(decideConsent(s, CONFIG, ID, BOB_ID, 'approve')).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
        noDecision(s);
    });

    it('no session goes to sign-in and decides nothing', async () => {
        const s = stub({ user: null });
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'approve')).resolves.toEqual({ kind: 'sign_in', authorizationId: ID });
        noDecision(s);
    });

    it.each([
        ['another owner', { details: { ...DETAILS, user: { id: BOB_ID, email: 'bob@example.com' } } }, 'wrong_account'],
        ['another client', { details: { ...DETAILS, client: { ...CHAT, id: OTHER_CLIENT } } }, 'not_allowed'],
        ['another callback', { details: { ...DETAILS, redirect_uri: 'https://evil.example/auth/callback' } }, 'not_allowed'],
        ['no ezil_role', { user: { ...ALICE, app_metadata: {} } as User }, 'no_access'],
        ['an unlisted scope', { details: { ...DETAILS, scope: 'openid phone' } }, 'not_allowed'],
    ])('Approve with %s is refused and never reaches GoTrue\'s consent endpoint', async (_label, options, reason) => {
        const s = stub(options);
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'approve')).resolves.toEqual({ kind: 'refused', reason });
        noDecision(s);
    });

    it.each([
        ['an Auth error', { decisionError: { message: 'gone' } }],
        ['an unreachable Auth server', { throws: 'decision' as const }],
        ['no redirect_url', { decision: {} }],
        ['a redirect to another host', { decision: { redirect_url: 'https://evil.example/auth/callback?code=c&state=s' } }],
        ['a redirect to another path', { decision: { redirect_url: 'https://chat.ezil.work/elsewhere?code=c&state=s' } }],
        ['a redirect over http', { decision: { redirect_url: 'http://chat.ezil.work/auth/callback?code=c&state=s' } }],
        ['a redirect with an extra parameter', { decision: { redirect_url: `${CALLBACK}?code=c&state=s&x=1` } }],
        ['a redirect without state', { decision: { redirect_url: `${CALLBACK}?code=c` } }],
        ['a javascript: redirect', { decision: { redirect_url: 'javascript:alert(1)' } }],
    ])('an Approve answered with %s is not_saved, never followed', async (_label, options) => {
        await expect(decideConsent(stub(options), CONFIG, ID, ALICE.id, 'approve')).resolves.toEqual({ kind: 'refused', reason: 'not_saved' });
    });

    it('a Deny answered with a code is not_saved, never followed', async () => {
        const s = stub({ decision: { redirect_url: `${CALLBACK}?code=c&state=s` } });
        await expect(decideConsent(s, CONFIG, ID, ALICE.id, 'deny')).resolves.toEqual({ kind: 'refused', reason: 'not_saved' });
    });
});

describe('refusal codes', () => {
    it('only the known codes are recognised (the page shows its own text for each, never the query value)', () => {
        for (const code of CONSENT_REFUSALS) expect(isConsentRefusal(code)).toBe(true);
        for (const value of ['', 'toString', '__proto__', 'EXPIRED', '<script>', ['expired'], null]) expect(isConsentRefusal(value)).toBe(false);
    });
});

describe('no sign-up, provisioning or credit grant', () => {
    const app = join(__dirname, '..', '..');
    const sources = ['server/auth/oauth-consent.ts', 'app/oauth/consent/page.tsx', 'app/oauth/consent/decision/route.ts']
        .map(path => [path, readFileSync(join(app, path), 'utf8')] as const);

    it.each(sources)('%s imports nothing that creates, links, enrolls or credits an account', (_path, source) => {
        const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1]);
        for (const forbidden of [/auth\/bridge/, /supabase-admin/, /ai-enrollment/, /auth0-account/, /linked-session/, /billing/, /server\/db/, /credit/]) {
            expect(imports.filter(path => forbidden.test(path!)), String(forbidden)).toEqual([]);
        }
        expect(source).not.toMatch(/\b(signUp|createUser|admin\.|generateLink|enrollAiMember|bridgeAuth0Identity)\b/);
    });
});
