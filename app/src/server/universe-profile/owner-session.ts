/**
 * One short-lived access token for the builder's OWN OS account, through the same supported GoTrue path an EZiL ID
 * sign-in uses (auth/bridge.ts: `generateLink` does not send mail; `verifyOtp` redeems it). The caller passes a fresh,
 * non-persisting service-role client (auth/supabase-admin.ts) used for this mint only.
 *
 * Only for the account whose `app_metadata.auth0_sub` is the subject just verified from the builder's EZiL ID token,
 * checked before the link is made and again on the linked user. The new session's refresh token is revoked at once
 * (`scope: 'local'`, this session only): the Gateway verifies the access token's ES256 signature and claims, never
 * the session, so the token works until its own expiry and nothing longer-lived exists. The token, link hash and
 * refresh token are never logged or kept.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { readAccessTokenClaims } from '@/server/lib/ai-credential';

import type { MintOutcome } from './editor-credential';

const unavailable: MintOutcome = { ok: false, reason: 'ai_credential_unavailable' };
const mismatch: MintOutcome = { ok: false, reason: 'ai_identity_mismatch' };
const subjectOf = (metadata: unknown) => (metadata && typeof metadata === 'object' ? (metadata as { auth0_sub?: unknown }).auth0_sub : undefined);

export async function mintOwnerAccessToken(admin: SupabaseClient, userId: string, subject: string, signal: AbortSignal): Promise<MintOutcome> {
    const found = await admin.auth.admin.getUserById(userId);
    const user = found.data?.user;
    if (found.error || !user) return unavailable;
    if (user.id !== userId || subjectOf(user.app_metadata) !== subject) return mismatch;
    if (!user.email) return unavailable;
    if (signal.aborted) return unavailable;

    const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
    const hash = link.data?.properties?.hashed_token;
    if (link.error || !hash) return unavailable;
    if (link.data.user?.id !== userId || subjectOf(link.data.user.app_metadata) !== subject) return mismatch;
    if (signal.aborted) return unavailable;

    const verified = await admin.auth.verifyOtp({ type: 'magiclink', token_hash: hash });
    const session = verified.data?.session;
    if (!session) return unavailable;
    const accessToken = session.access_token;
    // Revoke the refresh session first, whatever happens next; a failed revoke only leaves a refresh token nobody holds.
    const revoked = await admin.auth.admin.signOut(accessToken, 'local').catch(() => ({ error: true }));
    if (revoked.error) console.warn('[universe-profile] owner session revoke unavailable');
    if (verified.error || verified.data.user?.id !== userId || readAccessTokenClaims(accessToken)?.sub !== userId) return unavailable;
    return { ok: true, accessToken };
}
