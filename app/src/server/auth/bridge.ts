import 'server-only';

import { mcpIdentityBootstrapAudience } from '@/server/api/onboarding-delegation';
import { createClient } from '@/utils/supabase/server';

import { Auth0Error, type Auth0Identity } from './auth0';
import { enrollAiMember } from './ai-enrollment';
import { createVerifiedAuth0Account, withBrowserAuth0AccountLock } from './auth0-account';
import { redeemLinkedSession } from './linked-session';
import { createAdminClient } from './supabase-admin';

/**
 * A silent (`prompt=none`) sign-in only refreshes the retained identity of whoever is signed in to the OS; it must
 * never switch the OS account to whoever holds the id.ezil.work session (review #3). Call it before
 * `bridgeAuth0Identity`, whose `verifyOtp` replaces the session cookies.
 *
 * - No Supabase session: there is no account to switch away from.
 * - The signed-in user's linked `app_metadata.auth0_sub` must be this Auth0 subject.
 * - A user not linked yet must have this verified email: the bridge would link exactly that account, not another.
 * - Anything else is `account_conflict`; a session that cannot be read is `session_failed`. Either way the caller
 *   sends the person to the sign-in page, never into the other account.
 */
export async function refuseSilentAccountSwitch(identity: Auth0Identity): Promise<void> {
    let claims: Record<string, unknown> | undefined;
    try {
        const { data, error } = await (await createClient()).auth.getClaims();
        if (error) throw error;
        claims = data?.claims as Record<string, unknown> | undefined;
    } catch { throw new Auth0Error('session_failed'); }
    if (!claims) return;
    const metadata = claims.app_metadata;
    const linked = metadata && typeof metadata === 'object' ? (metadata as { auth0_sub?: unknown }).auth0_sub : undefined;
    if (linked !== undefined && linked !== null) {
        if (linked !== identity.sub) throw new Auth0Error('account_conflict');
        return;
    }
    if (typeof claims.email !== 'string' || claims.email.toLowerCase() !== identity.email.toLowerCase()) throw new Auth0Error('account_conflict');
}

async function resolveBrowserAuth0Account(admin: ReturnType<typeof createAdminClient>['auth']['admin'], identity: Auth0Identity) {
    const email = identity.email.toLowerCase();
    let user;
    // Supabase admin has no email lookup API. Do not silently search only page 1.
    const perPage = 1000;
    for (let page = 1; ; page += 1) {
        const { data, error } = await admin.listUsers({ page, perPage });
        if (error || !data) throw new Auth0Error('session_failed');
        user = data.users.find(candidate => candidate.email?.toLowerCase() === email);
        if (user || data.users.length < perPage) break;
    }
    if (!user) {
        user = await createVerifiedAuth0Account(admin, identity);
    } else {
        const subject = user.app_metadata.auth0_sub;
        if (subject !== undefined && subject !== null && subject !== identity.sub) throw new Auth0Error('account_conflict');
        if (subject == null) {
            const { error } = await admin.updateUserById(user.id, {
                app_metadata: { ...user.app_metadata, auth0_sub: identity.sub },
            });
            if (error) throw new Auth0Error('session_failed');
        }
        // Round 5 D1: the caller verified this email at Auth0, so confirm the Supabase copy
        // (GoTrue omits email_confirmed_at when unset). Otherwise enrollment refuses with
        // email_unconfirmed. Best effort: a failure never blocks the sign-in.
        if (!user.email_confirmed_at) {
            try {
                const { error } = await admin.updateUserById(user.id, { email_confirm: true });
                if (error) console.warn('[auth0] email confirmation unavailable');
            } catch {
                console.warn('[auth0] email confirmation unavailable');
            }
        }
    }
    return user;
}

/**
 * The bridge for a sign-in that started on `/oauth/consent` (the callback's return is `isOAuthConsentReturn`): an
 * app is asking who someone is, so only an EZiL OS account that already exists may sign in. The account must have
 * this verified email, be linked to exactly this Auth0 subject (`app_metadata.auth0_sub`) and be confirmed
 * (`email_confirmed_at`). Then it gets the same session `bridgeAuth0Identity` mints, and nothing else happens:
 *   - an unknown EZiL ID, an account not linked yet, or an unconfirmed one: `consent_account_required`, with no
 *     account created, linked, confirmed or updated;
 *   - no AI enrollment (`ezil_os_ai_enroller`), so no membership and no credit grant from this path;
 *   - an account linked to another subject: `account_conflict`, as the ordinary bridge says.
 * Ordinary sign-in (`bridgeAuth0Identity`) is unchanged. The caller must first verify the Auth0 ID token.
 */
export async function bridgeExistingAuth0Identity(identity: Auth0Identity): Promise<void> {
    const admin = createAdminClient().auth.admin;
    const email = identity.email.toLowerCase();
    let user;
    const perPage = 1000;
    for (let page = 1; ; page += 1) {
        const { data, error } = await admin.listUsers({ page, perPage });
        if (error || !data) throw new Auth0Error('session_failed');
        user = data.users.find(candidate => candidate.email?.toLowerCase() === email);
        if (user || data.users.length < perPage) break;
    }
    const subject = user?.app_metadata?.auth0_sub;
    if (user && subject !== undefined && subject !== null && subject !== identity.sub) throw new Auth0Error('account_conflict');
    if (!user || subject !== identity.sub || !user.email_confirmed_at) throw new Auth0Error('consent_account_required');
    await redeemLinkedSession(admin, createClient, { userId: user.id, email, sub: identity.sub });
}

/** The caller must first verify the Auth0 ID token, including verified email. */
export async function bridgeAuth0Identity(identity: Auth0Identity): Promise<void> {
    const admin = createAdminClient().auth.admin;
    const resolve = () => resolveBrowserAuth0Account(admin, identity);
    const user = mcpIdentityBootstrapAudience(process.env)
        ? await withBrowserAuth0AccountLock((await import('@/server/db')).db, identity, resolve)
        : await resolve();
    const email = identity.email.toLowerCase();
    // The guarded SQL updates JWT app metadata before GoTrue mints the session.
    // Enrollment is best effort (coded `ai-enroll` log); it never replaces the link or OTP
    // checks below. On success it also wakes this user's outbox rows waiting on the account.
    await enrollAiMember(user.id, identity.sub);
    // generateLink does not send mail. Redeem only on the normal SSR client so
    // its setAll writes the existing Supabase cookies consumed by ctx.user.
    await redeemLinkedSession(admin, createClient, { userId: user.id, email, sub: identity.sub });
}
