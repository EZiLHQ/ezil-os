import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mintOwnerAccessToken } from './owner-session';

const USER = '11111111-1111-4111-8111-111111111111';
const SUBJECT = 'auth0|builder';
const jwt = (sub: string) => ['e30', Buffer.from(JSON.stringify({ sub, exp: 4_000_000_000 })).toString('base64url'), 'sig'].join('.');
const TOKEN = jwt(USER);
const linked = { id: USER, email: 'builder@example.test', app_metadata: { auth0_sub: SUBJECT } };

function admin(overrides: { user?: unknown; linkUser?: unknown; verify?: unknown; signOut?: () => Promise<unknown> } = {}) {
    const calls: string[] = [];
    const client = {
        auth: {
            admin: {
                getUserById: vi.fn(async () => { calls.push('get'); return { data: { user: overrides.user ?? linked }, error: null }; }),
                generateLink: vi.fn(async () => {
                    calls.push('link');
                    return { data: { user: overrides.linkUser ?? linked, properties: { hashed_token: 'link-hash' } }, error: null };
                }),
                signOut: vi.fn(overrides.signOut ?? (async () => { calls.push('revoke'); return { data: null, error: null }; })),
            },
            verifyOtp: vi.fn(async () => {
                calls.push('verify');
                return overrides.verify ?? { data: { user: { id: USER }, session: { access_token: TOKEN, refresh_token: 'refresh' } }, error: null };
            }),
        },
    };
    return { client: client as unknown as SupabaseClient, raw: client, calls };
}
const signal = () => new AbortController().signal;

afterEach(() => vi.restoreAllMocks());

describe('owner access token mint', () => {
    it('mints through generateLink + verifyOtp for the linked account only, and revokes the refresh session at once', async () => {
        const { client, raw, calls } = admin();
        expect(await mintOwnerAccessToken(client, USER, SUBJECT, signal())).toEqual({ ok: true, accessToken: TOKEN });
        expect(calls).toEqual(['get', 'link', 'verify', 'revoke']);
        expect(raw.auth.admin.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: linked.email });
        expect(raw.auth.verifyOtp).toHaveBeenCalledWith({ type: 'magiclink', token_hash: 'link-hash' });
        expect(raw.auth.admin.signOut).toHaveBeenCalledWith(TOKEN, 'local');
    });

    it('never makes a link for an account linked to another (or no) EZiL ID subject', async () => {
        for (const app_metadata of [{ auth0_sub: 'auth0|other' }, {}, null]) {
            const { client, calls } = admin({ user: { ...linked, app_metadata } });
            expect(await mintOwnerAccessToken(client, USER, SUBJECT, signal())).toEqual({ ok: false, reason: 'ai_identity_mismatch' });
            expect(calls).toEqual(['get']);
        }
    });

    it('refuses a link that resolved to another user before redeeming it', async () => {
        const { client, calls } = admin({ linkUser: { ...linked, id: '33333333-3333-4333-8333-333333333333' } });
        expect(await mintOwnerAccessToken(client, USER, SUBJECT, signal())).toEqual({ ok: false, reason: 'ai_identity_mismatch' });
        expect(calls).toEqual(['get', 'link']);
    });

    it('revokes a session it will not use, and keeps a token whose revoke failed (no refresh token is held)', async () => {
        const other = admin({ verify: { data: { user: { id: USER }, session: { access_token: jwt('someone-else') } }, error: null } });
        expect(await mintOwnerAccessToken(other.client, USER, SUBJECT, signal())).toEqual({ ok: false, reason: 'ai_credential_unavailable' });
        expect(other.calls).toEqual(['get', 'link', 'verify', 'revoke']);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const failed = admin({ signOut: async () => { throw new Error('gotrue'); } });
        expect(await mintOwnerAccessToken(failed.client, USER, SUBJECT, signal())).toEqual({ ok: true, accessToken: TOKEN });
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/link-hash|refresh|sig/);
    });

    it('stops before the link once the budget is spent', async () => {
        const aborted = new AbortController();
        aborted.abort();
        const { client, calls } = admin();
        expect(await mintOwnerAccessToken(client, USER, SUBJECT, aborted.signal)).toEqual({ ok: false, reason: 'ai_credential_unavailable' });
        expect(calls).toEqual(['get']);
    });
});
