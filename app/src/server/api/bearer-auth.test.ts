/**
 * `userFromBearer` — the header half of `createTRPCContext`.
 *
 * This is the seam where a second way to AUTHENTICATE was added (so `sdk/` and
 * the `mcp/` connector, which have no cookie jar, can call the same API the
 * browser does) without adding a second way to AUTHORIZE. The property that
 * matters is the one asserted hardest below: a bearer that is present but does
 * not check out must resolve to `null`, never fall through to the cookie.
 */
import { describe, expect, it } from 'vitest';

import type { User } from '@supabase/supabase-js';

import { type BearerVerifier, userFromBearer } from './bearer-auth';

const ALICE = { id: 'alice-uuid' } as User;

/** An unsigned JWT-shaped token: only its payload is read here, and the verifier stands in for GoTrue. */
const jwt = (claims: Record<string, unknown>) =>
    `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const GOOD = jwt({ sub: 'alice-uuid', role: 'authenticated' });
const WRONG = jwt({ sub: 'alice-uuid', role: 'authenticated', expired: true });

/** Accepts exactly one token; anything else is rejected the way GoTrue would. */
const verifier = (goodToken: string, cookieUser: User | null = null): BearerVerifier & { calls: (string | undefined)[] } => {
    const calls: (string | undefined)[] = [];
    return {
        calls,
        auth: {
            async getUser(jwt?: string) {
                calls.push(jwt);
                if (jwt === undefined) return { data: { user: cookieUser }, error: null };
                return jwt === goodToken
                    ? { data: { user: ALICE }, error: null }
                    : { data: { user: null }, error: { message: 'invalid JWT' } };
            },
        },
    };
};

const headers = (value?: string) => new Headers(value ? { authorization: value } : {});

describe('userFromBearer', () => {
    it('returns undefined when no Authorization header is offered — meaning "use the cookie"', async () => {
        const v = verifier(GOOD);
        await expect(userFromBearer(v, headers())).resolves.toBeUndefined();
        expect(v.calls).toEqual([]);
    });

    it('resolves a valid bearer to its user', async () => {
        const v = verifier(GOOD);
        await expect(userFromBearer(v, headers(`Bearer ${GOOD}`))).resolves.toEqual(ALICE);
        expect(v.calls).toEqual([GOOD]);
    });

    it('is case-insensitive in the scheme and tolerates extra whitespace', async () => {
        const v = verifier(GOOD);
        await expect(userFromBearer(v, headers(`bearer   ${GOOD}`))).resolves.toEqual(ALICE);
        await expect(userFromBearer(v, headers(`  BEARER ${GOOD}  `))).resolves.toEqual(ALICE);
    });

    // 🔴 The whole point. Each of these is a request that OFFERED a credential
    // and failed to prove it. If any returned `undefined`, the caller would go
    // on to read the session cookie and serve the browser's own user — handing
    // a stranger's dead token the signed-in user's computers.
    it.each([
        ['an expired/forged token', `Bearer ${WRONG}`],
        ['an empty token', 'Bearer    '],
        ['a token with no scheme', GOOD],
        ['the wrong scheme', 'Basic Z29vZA=='],
        ['a scheme-only header', 'Bearer'],
    ])('never falls back to the cookie for %s', async (_label, header) => {
        const v = verifier(GOOD, ALICE); // cookie WOULD authenticate as Alice
        const result = await userFromBearer(v, headers(header));
        expect(result).toBeNull();
        expect(result).not.toBeUndefined();
    });

    it('resolves to null — not a throw — when the verifier reports an error', async () => {
        const v = verifier(GOOD);
        await expect(userFromBearer(v, headers(`Bearer ${WRONG}`))).resolves.toBeNull();
        expect(v.calls).toEqual([WRONG]);
    });
});

describe('userFromBearer — header parsing hardening', () => {
    const v = (): BearerVerifier => ({
        auth: {
            async getUser(jwt?: string) {
                return jwt === GOOD
                    ? { data: { user: ALICE }, error: null }
                    : { data: { user: null }, error: { message: 'invalid' } };
            },
        },
    });

    // Applied to an attacker-controlled header, so it must not be the
    // `\s+(.+)` shape CodeQL flags for polynomial backtracking.
    it('matches a very long token without catastrophic backtracking', async () => {
        const started = Date.now();
        await userFromBearer(v(), new Headers({ authorization: `Bearer ${'a'.repeat(50_000)}` }));
        expect(Date.now() - started).toBeLessThan(1000);
    });

    it('accepts a tab as the separator, per RFC 7230 whitespace', async () => {
        const h = new Headers({ authorization: `Bearer\t${GOOD}` });
        await expect(userFromBearer(v(), h)).resolves.toEqual(ALICE);
    });

    it('does not treat a multi-word value as the first word', async () => {
        // "bad good" must not match as token "bad" — the whole value is the token.
        await expect(userFromBearer(v(), new Headers({ authorization: `Bearer bad ${GOOD}` }))).resolves.toBeNull();
    });
});

/**
 * The privilege boundary (`oauth-client-token.ts`): a token GoTrue minted for an app the person approved on
 * `/oauth/consent` is a valid Supabase token for that person, and the OS API still refuses it — as `null`, never
 * `undefined`, so it cannot fall back to the browser's cookie either.
 */
describe('userFromBearer — OAuth client tokens are refused', () => {
    it.each([
        ['the Chat client', jwt({ sub: 'alice-uuid', role: 'authenticated', client_id: '9f1c6c1e-0000-4000-8000-00000000c4a7' })],
        ['an empty client_id', jwt({ sub: 'alice-uuid', role: 'authenticated', client_id: '' })],
        ['a null client_id', jwt({ sub: 'alice-uuid', role: 'authenticated', client_id: null })],
    ])('refuses %s even when GoTrue would accept the token, without asking GoTrue', async (_label, token) => {
        // This verifier accepts the client token itself, exactly as `GET /auth/v1/user` does.
        const v = verifier(token, ALICE);
        const result = await userFromBearer(v, headers(`Bearer ${token}`));
        expect(result).toBeNull();
        expect(v.calls).toEqual([]);
    });

    it.each([
        ['a non-JWT string', 'opaque-token'],
        ['a payload that is not JSON', 'aGVhZA.bm90LWpzb24.sig'],
        ['a payload that is a JSON array', `aGVhZA.${Buffer.from('[1]').toString('base64url')}.sig`],
    ])('fails closed on %s', async (_label, token) => {
        const v = verifier(token, ALICE);
        await expect(userFromBearer(v, headers(`Bearer ${token}`))).resolves.toBeNull();
        expect(v.calls).toEqual([]);
    });

    it('still accepts an ordinary session token (sdk/, mcp/), which has no client_id', async () => {
        const v = verifier(GOOD);
        await expect(userFromBearer(v, headers(`Bearer ${GOOD}`))).resolves.toEqual(ALICE);
    });
});
