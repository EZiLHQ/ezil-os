import { type NextRequest, NextResponse } from 'next/server';

import { consentSignInUrl, decideConsent, readConsentConfig } from '@/server/auth/oauth-consent';
import { isAuthorizationId, OAUTH_CONSENT_PATH, oauthConsentRoute } from '@/utils/constants';
import { ownedPublicOrigin } from '@/utils/forwarded';
import { createClient } from '@/utils/supabase/server';

const field = (form: FormData | null, name: string): string | null => {
    const value = form?.getAll(name) ?? [];
    // One value, exactly: a repeated field is not a decision this form could have sent.
    return value.length === 1 && typeof value[0] === 'string' ? value[0] : null;
};

/**
 * `POST /oauth/consent/decision` — the consent page's Approve and Deny (`server/auth/oauth-consent.ts` has the
 * rules). A plain form POST answered with a 303, like `/auth/signout`; `proxy.ts` has already refused a cross-site
 * one. Where it goes:
 *   - recorded: GoTrue's `redirect_url`, on the redirect URI the page showed (`code` or `error`, and `state`);
 *   - no session: the existing sign-in, returning to the consent page (never to this POST);
 *   - refused: the consent page again with only a known `error` code, which shows why.
 * Off, or with a stage config that is not exact (`readConsentConfig`), it is a 404 before anything is read.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
    const config = readConsentConfig();
    if (!config) return new NextResponse('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    let form: FormData | null = null;
    try { form = await request.formData(); } catch { /* no form: refused below */ }
    const authorizationId = field(form, 'authorization_id');

    let destination: string;
    if (!isAuthorizationId(authorizationId)) {
        destination = `${OAUTH_CONSENT_PATH}?error=invalid_request`;
    } else {
        const result = await decideConsent(await createClient(), config, authorizationId, field(form, 'account'), field(form, 'decision'));
        destination = result.kind === 'redirect' ? result.url
            : result.kind === 'sign_in' ? consentSignInUrl(result.authorizationId)
                : `${oauthConsentRoute(authorizationId)}&error=${result.reason}`;
    }
    const response = NextResponse.redirect(new URL(destination, ownedPublicOrigin(request.headers, request.url)), 303);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
}
