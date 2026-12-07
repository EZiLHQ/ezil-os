/**
 * `qa-password-consent.ts`: the QA-only staging sign-in into `/oauth/consent`
 * (`.receipts/chat-qa-pair-stage-20261206/ROUTE-CONTRACT.md`). Supabase Auth is an interface stub built by a counted
 * factory, so "never contacts GoTrue" is asserted as "never built a client", not only "never called sign-in".
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The issuer built into the image (`@/env`, inlined by Next at build time): what `createClient` really contacts. */
const built = vi.hoisted(() => ({ issuer: 'https://13-203-99-168.sslip.io' as string | undefined }));
vi.mock('server-only', () => ({}));
vi.mock('@/env', () => ({ env: { get NEXT_PUBLIC_SUPABASE_URL() { return built.issuer; } } }));

import {
    isQaRefusal, isQaStageOrigin, QA_PREVIEW_ISSUER, QA_REFUSALS, QA_STAGE_ORIGIN, type QaSignInClient, type QaSignInConfig,
    type QaSignInInput, qaSignIn, readQaSignInConfig, resetQaRateLimitForTests,
} from './qa-password-consent';

const ID = 'AbC123_-xyz';
const CHAT_ID = '9f1c6c1e-0000-4000-8000-00000000c4a7';
const CALLBACK = 'https://chat.ezil.work/auth/callback';
const ALICE = { id: '0a1b2c3d-0000-4000-8000-00000000a11c', email: 'qa-alice@example.com' };
const BOB = { id: '0a1b2c3d-0000-4000-8000-0000000000b0', email: 'qa-bob@example.com' };
const ACCOUNTS = `${ALICE.id}=${ALICE.email},${BOB.id}=${BOB.email}`;
const ENV = {
    EZIL_QA_PASSWORD_SIGNIN: 'enabled',
    EZIL_OAUTH_CONSENT_ENABLED: 'true',
    EZIL_OAUTH_CONSENT_CLIENT_ID: CHAT_ID,
    EZIL_OAUTH_CONSENT_REDIRECT_URI: CALLBACK,
    NEXT_PUBLIC_SUPABASE_URL: 'https://13-203-99-168.sslip.io',
    EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS: ACCOUNTS,
};
const CONFIG = readQaSignInConfig(ENV) as QaSignInConfig;
const CONSENT_PATH = `/oauth/consent?authorization_id=${ID}`;
const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const MINUTE = 60_000;

type Calls = { clients: number; signIn: { email: string; password: string }[]; getUser: number; signOut: unknown[] };

function stub(options: {
    signInError?: unknown; throws?: 'factory' | 'signIn' | 'getUser' | 'signOut';
    user?: { id: string; email?: string } | null; userError?: unknown;
} = {}): { client: () => Promise<QaSignInClient>; calls: Calls } {
    const calls: Calls = { clients: 0, signIn: [], getUser: 0, signOut: [] };
    const user = options.user === undefined ? ALICE : options.user;
    // Only the three methods qaSignIn uses; the type is the real SSR client's, so the stub is cast to it.
    const client = {
        auth: {
            signInWithPassword: async (credentials: { email: string; password: string }) => {
                calls.signIn.push(credentials);
                if (options.throws === 'signIn') throw new Error('network: provider text');
                return { error: options.signInError ?? null };
            },
            getUser: async () => {
                calls.getUser += 1;
                if (options.throws === 'getUser') throw new Error('network');
                return options.userError ? { data: { user: null }, error: options.userError } : { data: { user }, error: null };
            },
            signOut: async (scope: unknown) => {
                calls.signOut.push(scope);
                if (options.throws === 'signOut') throw new Error('network');
                return { error: null };
            },
        },
    } as unknown as QaSignInClient;
    return {
        calls,
        client: async () => {
            calls.clients += 1;
            if (options.throws === 'factory') throw new Error('supabase env missing');
            return client;
        },
    };
}

const input = (overrides: Partial<QaSignInInput> = {}): QaSignInInput => ({
    authorizationId: ID, email: ALICE.email, password: 'correct horse battery', fetchSite: 'same-origin', origin: QA_STAGE_ORIGIN,
    now: T0, ...overrides,
});

beforeEach(() => { resetQaRateLimitForTests(); built.issuer = QA_PREVIEW_ISSUER; });
afterEach(() => vi.unstubAllEnvs());

describe('readQaSignInConfig: default off, exact or nothing', () => {
    it('the exact staging config gives both accounts and the consent config', () => {
        expect(readQaSignInConfig(ENV)).toEqual({
            consent: { clientId: CHAT_ID, redirectUri: CALLBACK },
            accounts: [ALICE, BOB],
        });
        expect(QA_PREVIEW_ISSUER).toBe('https://13-203-99-168.sslip.io');
    });

    it('reads process.env by default, per call (a change takes effect without a restart)', () => {
        for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
        expect(readQaSignInConfig()).not.toBeNull();
        vi.stubEnv('EZIL_QA_PASSWORD_SIGNIN', 'disabled');
        expect(readQaSignInConfig()).toBeNull();
    });

    it.each([
        ['the production issuer', 'https://db.ezil.work'],
        ['another preview issuer', 'https://13-203-99-169.sslip.io'],
        ['the preview issuer with a trailing slash', 'https://13-203-99-168.sslip.io/'],
        ['an empty value', ''],
    ])('🔴 an image built with %s is off even when the runtime env is exactly the staging app.env', (_label, issuer) => {
        // Injected directly, and through `@/env` (the default, as the route calls it).
        expect(readQaSignInConfig(ENV, issuer)).toBeNull();
        built.issuer = issuer;
        expect(readQaSignInConfig(ENV)).toBeNull();
        // Positive control: the same runtime env with the preview issuer built in is on, both ways.
        expect(readQaSignInConfig(ENV, QA_PREVIEW_ISSUER)).not.toBeNull();
        built.issuer = QA_PREVIEW_ISSUER;
        expect(readQaSignInConfig(ENV)).not.toBeNull();
    });

    it('an image with no issuer built in (through @/env) is off', () => {
        built.issuer = undefined;
        expect(readQaSignInConfig(ENV)).toBeNull();
    });

    it('a runtime issuer that differs is off even when the preview issuer is built in', () => {
        expect(readQaSignInConfig({ ...ENV, NEXT_PUBLIC_SUPABASE_URL: 'https://db.ezil.work' }, QA_PREVIEW_ISSUER)).toBeNull();
    });

    const without = (name: keyof typeof ENV) => Object.fromEntries(Object.entries(ENV).filter(([key]) => key !== name));

    it.each(Object.keys(ENV) as (keyof typeof ENV)[])('with %s unset it is off', (name) => {
        expect(readQaSignInConfig(without(name))).toBeNull();
    });

    it.each([
        ['flag empty', 'EZIL_QA_PASSWORD_SIGNIN', ''],
        ['flag true', 'EZIL_QA_PASSWORD_SIGNIN', 'true'],
        ['flag 1', 'EZIL_QA_PASSWORD_SIGNIN', '1'],
        ['flag Enabled', 'EZIL_QA_PASSWORD_SIGNIN', 'Enabled'],
        ['flag with a space', 'EZIL_QA_PASSWORD_SIGNIN', ' enabled'],
        ['consent off', 'EZIL_OAUTH_CONSENT_ENABLED', 'false'],
        ['consent client upper-case', 'EZIL_OAUTH_CONSENT_CLIENT_ID', CHAT_ID.toUpperCase()],
        ['consent callback elsewhere', 'EZIL_OAUTH_CONSENT_REDIRECT_URI', 'https://evil.example/auth/callback'],
        ['the production issuer', 'NEXT_PUBLIC_SUPABASE_URL', 'https://db.ezil.work'],
        ['the issuer with a trailing slash', 'NEXT_PUBLIC_SUPABASE_URL', 'https://13-203-99-168.sslip.io/'],
        ['the issuer over http', 'NEXT_PUBLIC_SUPABASE_URL', 'http://13-203-99-168.sslip.io'],
        ['another sslip issuer', 'NEXT_PUBLIC_SUPABASE_URL', 'https://13-203-99-169.sslip.io'],
        ['no accounts', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', ''],
        ['one account', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email}`],
        ['three accounts', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ACCOUNTS},0a1b2c3d-0000-4000-8000-0000000000c0=qa-carol@example.com`],
        ['a trailing comma', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ACCOUNTS},`],
        ['a space after the comma', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email}, ${BOB.id}=${BOB.email}`],
        ['a semicolon separator', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email};${BOB.id}=${BOB.email}`],
        ['the same id twice', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email},${ALICE.id}=${BOB.email}`],
        ['the same email twice', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email},${BOB.id}=${ALICE.email}`],
        ['an upper-case id', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id.toUpperCase()}=${ALICE.email},${BOB.id}=${BOB.email}`],
        ['an upper-case email', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=QA-Alice@example.com,${BOB.id}=${BOB.email}`],
        ['an id that is not a UUID', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `alice=${ALICE.email},${BOB.id}=${BOB.email}`],
        ['a version-0 UUID', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `0a1b2c3d-0000-0000-0000-00000000a11c=${ALICE.email},${BOB.id}=${BOB.email}`],
        ['an email without a domain dot', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=qa-alice@localhost,${BOB.id}=${BOB.email}`],
        ['a missing email', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=,${BOB.id}=${BOB.email}`],
        ['a missing id', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `=${ALICE.email},${BOB.id}=${BOB.email}`],
        ['a third field', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.id}=${ALICE.email}=x,${BOB.id}=${BOB.email}`],
        ['the email first', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', `${ALICE.email}=${ALICE.id},${BOB.id}=${BOB.email}`],
        ['a wildcard', 'EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS', '*'],
    ])('with %s it is off', (_label, name, value) => {
        expect(readQaSignInConfig({ ...ENV, [name]: value })).toBeNull();
    });
});

describe('isQaStageOrigin: the public origin, derived like the other stage-only auth routes', () => {
    const headers = (values: Record<string, string>) => new Headers(values);
    const LOOPBACK = 'http://127.0.0.1:3000/auth/qa/password';

    it('os-staging behind the proxy (forwarded host and scheme) is the stage', () => {
        expect(isQaStageOrigin(headers({ host: '127.0.0.1:3000', 'x-forwarded-host': 'os-staging.ezil.work', 'x-forwarded-proto': 'https' }), LOOPBACK)).toBe(true);
        expect(isQaStageOrigin(headers({ host: 'os-staging.ezil.work:443', 'x-forwarded-proto': 'https' }), LOOPBACK)).toBe(true);
    });

    it.each([
        ['production', { 'x-forwarded-host': 'os.ezil.work', 'x-forwarded-proto': 'https' }],
        ['production (os-prod)', { 'x-forwarded-host': 'os-prod.ezil.work', 'x-forwarded-proto': 'https' }],
        ['the landing site', { 'x-forwarded-host': 'os.ezil.org', 'x-forwarded-proto': 'https' }],
        ['another host', { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' }],
        ['a look-alike suffix', { 'x-forwarded-host': 'os-staging.ezil.work.evil.example', 'x-forwarded-proto': 'https' }],
        ['plain http', { 'x-forwarded-host': 'os-staging.ezil.work', 'x-forwarded-proto': 'http' }],
        ['no scheme said', { 'x-forwarded-host': 'os-staging.ezil.work' }],
        ['a non-default port', { 'x-forwarded-host': 'os-staging.ezil.work:8443', 'x-forwarded-proto': 'https' }],
        ['local development', { host: '127.0.0.1:3000' }],
    ])('%s is not the stage', (_label, values) => {
        expect(isQaStageOrigin(headers(values as Record<string, string>), LOOPBACK)).toBe(false);
    });
});

describe('qaSignIn: the allowlisted account, and only it, reaches consent', () => {
    it('signs the allowlisted account in on the SSR client and goes to exactly the consent path', async () => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input())).resolves.toEqual({ kind: 'redirect', url: CONSENT_PATH });
        expect(s.calls).toEqual({ clients: 1, signIn: [{ email: ALICE.email, password: 'correct horse battery' }], getUser: 1, signOut: [] });
    });

    it('trims and lower-cases the typed address before matching, and signs in with the allowlisted spelling', async () => {
        const s = stub({ user: BOB });
        await expect(qaSignIn(s.client, CONFIG, input({ email: '  QA-Bob@Example.COM \t' }))).resolves.toEqual({ kind: 'redirect', url: CONSENT_PATH });
        expect(s.calls.signIn).toEqual([{ email: BOB.email, password: 'correct horse battery' }]);
    });

    it.each([
        ['another address', 'someone@example.com'],
        ['an allowlisted address with a suffix', 'qa-alice@example.com.evil.example'],
        ['an allowlisted address with a different domain', 'qa-alice@example.co'],
        ['an allowlisted id instead of an address', ALICE.id],
        ['an allowlisted address joined to another', `${ALICE.email},someone@example.com`],
        ['an empty address', ''],
    ])('🔴 %s is not_allowed and no Supabase client is built (GoTrue is never contacted)', async (_label, email) => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input({ email }))).resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
        expect(s.calls).toEqual({ clients: 0, signIn: [], getUser: 0, signOut: [] });
    });
});

describe('qaSignIn: browser same-origin first', () => {
    it.each([
        ['Sec-Fetch-Site same-site', 'same-site', QA_STAGE_ORIGIN],
        ['Sec-Fetch-Site cross-site', 'cross-site', QA_STAGE_ORIGIN],
        ['Sec-Fetch-Site none (a typed or bookmarked request, which proxy.ts lets through)', 'none', QA_STAGE_ORIGIN],
        ['neither header', null, null],
        ['Origin null', null, 'null'],
        ['Origin over http', null, 'http://os-staging.ezil.work'],
        ['Origin a look-alike', null, 'https://os-staging.ezil.work.evil.example'],
        ['Origin production', null, 'https://os.ezil.work'],
        ['Origin with a trailing slash', null, 'https://os-staging.ezil.work/'],
    ])('%s is not_allowed before anything else is looked at', async (_label, fetchSite, origin) => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input({ fetchSite, origin, authorizationId: '//evil.example' })))
            .resolves.toEqual({ kind: 'refused', reason: 'not_allowed' });
        expect(s.calls.clients).toBe(0);
    });

    it.each([
        ['Sec-Fetch-Site same-origin with any Origin', 'same-origin', 'https://evil.example'],
        ['no Sec-Fetch-Site and exactly the stage Origin', null, QA_STAGE_ORIGIN],
    ])('positive control: %s passes', async (_label, fetchSite, origin) => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input({ fetchSite, origin }))).resolves.toEqual({ kind: 'redirect', url: CONSENT_PATH });
    });
});

describe('qaSignIn: the authorization id, then the fields (open-redirect variants never steer anything)', () => {
    it.each([
        ['a protocol-relative URL', '//evil.example'],
        ['an absolute URL', 'https://evil.example/cb'],
        ['encoded slashes', '%2F%2Fevil.example'],
        ['a path', '/oauth/consent'],
        ['an extra parameter', `${ID}&next=//evil.example`],
        ['a query', `${ID}?x=1`],
        ['a traversal', '../user'],
        ['too long', 'a'.repeat(129)],
        ['empty', ''],
        ['absent or repeated (null)', null],
    ])('%s is invalid_request, with no client built', async (_label, authorizationId) => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input({ authorizationId }))).resolves.toEqual({ kind: 'refused', reason: 'invalid_request' });
        expect(s.calls.clients).toBe(0);
    });

    it('a bad id is invalid_request even with an address that is not allowlisted (id first)', async () => {
        await expect(qaSignIn(stub().client, CONFIG, input({ authorizationId: '//evil', email: 'someone@example.com' })))
            .resolves.toEqual({ kind: 'refused', reason: 'invalid_request' });
    });

    it.each([
        ['no email', { email: null }],
        ['no password', { password: null }],
        ['an empty password', { password: '' }],
        ['a password over 1024 characters', { password: 'p'.repeat(1025) }],
    ])('%s is invalid_request, with no client built', async (_label, overrides) => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input(overrides))).resolves.toEqual({ kind: 'refused', reason: 'invalid_request' });
        expect(s.calls.clients).toBe(0);
    });

    it.each([['1', 'p'], ['1024', 'p'.repeat(1024)]])('positive control: a password of %s characters is sent as typed', async (_label, password) => {
        const s = stub();
        await expect(qaSignIn(s.client, CONFIG, input({ password }))).resolves.toEqual({ kind: 'redirect', url: CONSENT_PATH });
        expect(s.calls.signIn).toEqual([{ email: ALICE.email, password }]);
    });
});

describe('qaSignIn: GoTrue failures never echo provider text', () => {
    it.each([
        ['an error answer', { signInError: { message: 'Invalid login credentials for qa-alice@example.com <script>' } }],
        ['a thrown sign-in', { throws: 'signIn' as const }],
        ['a client that cannot be built', { throws: 'factory' as const }],
    ])('%s is sign_in_failed, and nothing after it runs', async (_label, options) => {
        const s = stub(options);
        const result = await qaSignIn(s.client, CONFIG, input());
        expect(result).toEqual({ kind: 'refused', reason: 'sign_in_failed' });
        expect(JSON.stringify(result)).not.toMatch(/Invalid|script|network|provider|supabase/);
        expect(s.calls.getUser).toBe(0);
        expect(s.calls.signOut).toEqual([]);
    });
});

describe('qaSignIn: the session must be the allowlisted pair, or it is signed out', () => {
    it.each([
        ['the other allowlisted account', BOB],
        ['the same id with another email', { id: ALICE.id, email: 'someone@example.com' }],
        ['the same email with another id', { id: '0a1b2c3d-0000-4000-8000-0000000000ff', email: ALICE.email }],
        ['the same pair with the email in another case', { id: ALICE.id, email: 'QA-Alice@example.com' }],
        ['no email', { id: ALICE.id }],
        ['no user', null],
    ])('🔴 %s: signOut({ scope: "local" }) and wrong_account', async (_label, user) => {
        const s = stub({ user });
        await expect(qaSignIn(s.client, CONFIG, input())).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
        expect(s.calls.signOut).toEqual([{ scope: 'local' }]);
    });

    it.each([
        ['getUser errors', { userError: { message: 'bad jwt' } }],
        ['getUser throws', { throws: 'getUser' as const }],
        ['signOut throws as well', { user: BOB, throws: 'signOut' as const }],
    ])('%s: still signed out and wrong_account', async (_label, options) => {
        const s = stub(options);
        await expect(qaSignIn(s.client, CONFIG, input())).resolves.toEqual({ kind: 'refused', reason: 'wrong_account' });
        expect(s.calls.signOut).toEqual([{ scope: 'local' }]);
    });
});

describe('qaSignIn: per-instance fixed-window rate limit, before GoTrue', () => {
    const attempt = (s: ReturnType<typeof stub>, account: typeof ALICE, now: number) =>
        qaSignIn(s.client, CONFIG, input({ email: account.email, now }));

    it('5 attempts per account per 15 minutes; the 6th never builds a client; the other account is unaffected', async () => {
        const s = stub({ signInError: { message: 'bad password' } });
        for (let i = 0; i < 5; i += 1) {
            await expect(attempt(s, ALICE, T0 + i * MINUTE)).resolves.toEqual({ kind: 'refused', reason: 'sign_in_failed' });
        }
        await expect(attempt(s, ALICE, T0 + 5 * MINUTE)).resolves.toEqual({ kind: 'refused', reason: 'rate_limited' });
        expect(s.calls.clients).toBe(5);
        await expect(attempt(s, BOB, T0 + 5 * MINUTE)).resolves.toEqual({ kind: 'refused', reason: 'sign_in_failed' });
        // Still inside the window one millisecond before it ends; a fresh window exactly 15 minutes after it began.
        await expect(attempt(s, ALICE, T0 + 15 * MINUTE - 1)).resolves.toEqual({ kind: 'refused', reason: 'rate_limited' });
        await expect(attempt(s, ALICE, T0 + 15 * MINUTE)).resolves.toEqual({ kind: 'refused', reason: 'sign_in_failed' });
    });

    it('🔴 10 attempts in total per 15 minutes: refused by the total alone while the account is under its own limit', async () => {
        // Windows staggered so Alice's own window resets inside one total window.
        const s = stub({ signInError: { message: 'bad password' } });
        const ok = { kind: 'refused', reason: 'sign_in_failed' };
        await expect(attempt(s, BOB, T0)).resolves.toEqual(ok); // total window 1 starts
        await expect(attempt(s, ALICE, T0 + 10 * MINUTE)).resolves.toEqual(ok); // Alice's window starts at +10
        for (let i = 0; i < 4; i += 1) await expect(attempt(s, ALICE, T0 + 15 * MINUTE)).resolves.toEqual(ok); // Alice 5; total window 2 starts: 4
        await expect(attempt(s, ALICE, T0 + 25 * MINUTE)).resolves.toEqual(ok); // Alice's new window: 1; total 5
        for (let i = 0; i < 5; i += 1) await expect(attempt(s, BOB, T0 + 26 * MINUTE)).resolves.toEqual(ok); // Bob 5; total 10
        const clients = s.calls.clients;
        await expect(attempt(s, ALICE, T0 + 27 * MINUTE)).resolves.toEqual({ kind: 'refused', reason: 'rate_limited' }); // Alice at 1 of 5
        expect(s.calls.clients).toBe(clients);
        // Positive control: once total window 2 ends (+30), Alice is admitted again.
        await expect(attempt(s, ALICE, T0 + 30 * MINUTE)).resolves.toEqual(ok);
    });

    it('a refused request counts nowhere: not-allowlisted and rate-limited attempts use no budget', async () => {
        const s = stub();
        for (let i = 0; i < 20; i += 1) {
            await expect(qaSignIn(s.client, CONFIG, input({ email: 'someone@example.com' }))).resolves.toMatchObject({ reason: 'not_allowed' });
        }
        for (let i = 0; i < 5; i += 1) await expect(attempt(s, ALICE, T0)).resolves.toMatchObject({ kind: 'redirect' });
        for (let i = 0; i < 20; i += 1) await expect(attempt(s, ALICE, T0)).resolves.toMatchObject({ reason: 'rate_limited' });
        // Alice's 20 refusals did not fill the total: Bob still has his own 5.
        for (let i = 0; i < 5; i += 1) await expect(qaSignIn(stub({ user: BOB }).client, CONFIG, input({ email: BOB.email, now: T0 }))).resolves.toMatchObject({ kind: 'redirect' });
    });

    it('the allowlist is checked before the rate limit: a stranger is not_allowed, not rate_limited, when the total is full', async () => {
        const s = stub();
        for (let i = 0; i < 5; i += 1) await attempt(s, ALICE, T0);
        for (let i = 0; i < 5; i += 1) await qaSignIn(stub({ user: BOB }).client, CONFIG, input({ email: BOB.email, now: T0 }));
        await expect(attempt(s, ALICE, T0)).resolves.toMatchObject({ reason: 'rate_limited' });
        await expect(qaSignIn(s.client, CONFIG, input({ email: 'someone@example.com' }))).resolves.toMatchObject({ reason: 'not_allowed' });
    });
});

describe('refusal codes', () => {
    it('are exactly the five fixed codes; nothing else is recognised', () => {
        expect([...QA_REFUSALS]).toEqual(['invalid_request', 'not_allowed', 'rate_limited', 'sign_in_failed', 'wrong_account']);
        for (const code of QA_REFUSALS) expect(isQaRefusal(code)).toBe(true);
        for (const value of ['', 'toString', '__proto__', 'NOT_ALLOWED', 'expired', '<script>', ['not_allowed'], null]) expect(isQaRefusal(value)).toBe(false);
    });
});

describe('no sign-up, provisioning, metadata write or credit grant', () => {
    const app = join(__dirname, '..', '..');
    const sources = ['server/auth/qa-password-consent.ts', 'app/auth/qa/password/route.ts']
        .map(path => [path, readFileSync(join(app, path), 'utf8')] as const);

    it.each(sources)('%s imports nothing that creates, links, enrolls or credits an account', (_path, source) => {
        const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1]);
        expect(imports.length).toBeGreaterThan(1);
        for (const forbidden of [/auth\/bridge/, /supabase-admin/, /ai-enrollment/, /auth0/, /linked-session/, /billing/, /server\/db/, /credit/, /enroll/]) {
            expect(imports.filter(path => forbidden.test(path!)), String(forbidden)).toEqual([]);
        }
        expect(source).not.toMatch(/\b(signUp|createUser|admin\.|generateLink|enrollAiMember|bridgeAuth0Identity|updateUser|linkIdentity|inviteUserByEmail)\b/);
    });
});
