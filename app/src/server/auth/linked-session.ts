import 'server-only';

import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';

import { Auth0Error } from './auth0-error';
import { createAdminClient } from './supabase-admin';

/**
 * A Supabase session for an OS account already linked to a verified EZiL ID subject, minted exactly as the sign-in
 * bridge mints one (`./bridge.ts`): an admin magic link that must name this user and this subject, redeemed by a
 * `verifyOtp` that must return this user. The bridge redeems on its SSR cookie client; the Universe profile route
 * (`universe-profile/ai-credential.ts`) redeems on a cookie-less client here and keeps only the access token.
 *
 * 🔴 Never import `next/headers` or `@/utils/supabase/server` here (nor anything that does): a profile mint must never
 * write a cookie, so no Set-Cookie can ever reach Universe.
 */

/** What a redeeming client needs: the bridge passes its SSR client, the profile route an ephemeral one. */
export type Redeemer = { auth: Pick<SupabaseClient['auth'], 'verifyOtp' | 'signOut'> };
type LinkAdmin = Pick<ReturnType<typeof createAdminClient>['auth']['admin'], 'generateLink'>;

/** The account the link must name: its id, its (lower-case) email, and its linked EZiL ID subject. */
export interface LinkedAccount { userId: string; email: string; sub: string }

/**
 * Mint and redeem one magic link for `account`. `redeem` is called only after the generated link names exactly this
 * user and subject. A redemption that fails or returns anyone else is signed out locally and refused. Throws
 * `Auth0Error('session_failed')`, never provider text.
 */
export async function redeemLinkedSession(admin: LinkAdmin, redeem: () => Promise<Redeemer>, account: LinkedAccount): Promise<Session> {
    const { data, error } = await admin.generateLink({ type: 'magiclink', email: account.email });
    if (error || !data?.properties?.hashed_token || data.user?.id !== account.userId
        || data.user.app_metadata.auth0_sub !== account.sub) throw new Auth0Error('session_failed');
    const client = await redeem();
    const result = await client.auth.verifyOtp({ type: 'magiclink', token_hash: data.properties.hashed_token });
    if (result.error || !result.data.session || result.data.user?.id !== account.userId) {
        await client.auth.signOut({ scope: 'local' });
        throw new Auth0Error('session_failed');
    }
    return result.data.session;
}

/**
 * A supabase-js client with the anon key (the key the bridge redeems with), no cookies, nothing persisted or
 * refreshed, and every request bounded by `timeoutMs`. Unconfigured: `session_failed` before any request.
 */
export function createEphemeralAuthClient({ timeoutMs }: { timeoutMs: number }) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) throw new Auth0Error('session_failed');
    return createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { fetch: (input, init) => {
            const timeout = AbortSignal.timeout(timeoutMs);
            return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
        } },
    });
}

/**
 * One short-lived access token for `account`, for its own computers' AI credential. The session behind it is revoked
 * (`signOut` with the literal `'local'` scope: auth-js defaults to `'global'`, which would end every OS browser session
 * of this person) before the token leaves this function; `revoked` says whether that worked. The refresh token is
 * never returned, stored or logged.
 */
export async function mintLinkedAccessToken(account: LinkedAccount, { timeoutMs = 2_500 }: { timeoutMs?: number } = {}):
    Promise<{ accessToken: string; revoked: boolean }> {
    const admin = createAdminClient({ timeoutMs }).auth.admin;
    const client = createEphemeralAuthClient({ timeoutMs });
    const session = await redeemLinkedSession(admin, async () => client, account);
    let revoked: boolean;
    try {
        const { error } = await client.auth.signOut({ scope: 'local' });
        revoked = !error;
    } catch {
        revoked = false;
    }
    return { accessToken: session.access_token, revoked };
}
