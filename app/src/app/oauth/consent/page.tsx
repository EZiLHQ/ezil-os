import type { Metadata, Viewport } from 'next';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import {
    type ConsentRefusal, type ConsentView, consentSignInUrl, isConsentRefusal, loadConsent, readConsentConfig,
} from '@/server/auth/oauth-consent';
import { isAuthorizationId, OAUTH_CONSENT_PATH, oauthConsentRoute, RETURN_URL_PARAM, Routes } from '@/utils/constants';
import { createClient } from '@/utils/supabase/server';

export const metadata: Metadata = { title: 'Give an app access · EZiL OS', robots: { index: false, follow: false } };
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

/** What each refusal tells the person, and whether switching account can help. Never the provider's own text. */
const NOTICES: Record<ConsentRefusal, { title: string; body: string; switchAccount?: true }> = {
    invalid_request: {
        title: 'This link is incomplete',
        body: 'Go back to the app and start signing in again.',
    },
    expired: {
        title: 'This request has expired',
        body: 'It was already used or timed out. Go back to the app and start signing in again.',
    },
    wrong_account: {
        title: 'This request is for another account',
        body: 'The app started this request for a different EZiL account. Sign out, then sign in with that account.',
        switchAccount: true,
    },
    no_access: {
        title: 'This account can’t give apps access yet',
        body: 'Apps can only use EZiL accounts with membership. Contact contact@ezil.work if you think this is wrong.',
        switchAccount: true,
    },
    not_allowed: {
        title: 'Nothing was shared',
        body: 'This app asked for more than EZiL OS lets apps see. Nothing about your account was shared.',
    },
    already_granted: {
        title: 'This app already has access',
        body: 'You approved it before, so there was nothing to deny here and nothing new was shared. To remove its access, contact contact@ezil.work.',
    },
    not_saved: {
        title: 'Your choice wasn’t saved',
        body: 'Nothing was shared. Go back to the app and start signing in again.',
    },
};

const single = (value: string | string[] | undefined): string | null => (typeof value === 'string' ? value : null);

/** The first letter of an app or account name, for its monogram. */
const initial = (value: string) => (value.match(/[\p{L}\p{N}]/u)?.[0] ?? '·').toUpperCase();

/**
 * `/oauth/consent` — "<app> wants to know who you are" (`server/auth/oauth-consent.ts` has the rules).
 *
 * Drawn on the lock screen's Horizon wallpaper so it reads as EZiL OS itself, not as the app asking. Everything on
 * it comes from GoTrue's details for this one request and from the session Supabase Auth vouched for; the app's logo
 * and website are deliberately not shown (both are the app's own claims, and a logo is the easiest thing to fake).
 * Approve and Deny are one plain same-origin form POST to `./decision`, answered with a 303: no JavaScript needed,
 * and `proxy.ts` refuses a cross-site post before it gets there.
 */
export default async function OAuthConsentPage({
    searchParams,
}: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    // Read the request first: it makes this page dynamic, so the runtime stage config below is read per request
    // instead of being prerendered at build time (where it is unset) into a permanent static 404.
    const params = await searchParams;
    // Then, before any client is built: off, or a stage config that is not exact, means this page does not exist.
    const config = readConsentConfig();
    if (!config) notFound();
    const authorizationId = single(params.authorization_id);

    // A decision that came back refused (`./decision`) says why, without asking GoTrue again.
    const returned = single(params.error);
    if (isConsentRefusal(returned)) return <ConsentNotice reason={returned} authorizationId={authorizationId} />;

    const result = await loadConsent(await createClient(), config, authorizationId);
    if (result.kind === 'sign_in') redirect(consentSignInUrl(result.authorizationId));
    // Approved before (GoTrue's prior consent), re-checked on this session: back to Chat's exact callback.
    if (result.kind === 'redirect') redirect(result.url);
    if (result.kind === 'refused') return <ConsentNotice reason={result.reason} authorizationId={authorizationId} />;
    return <ConsentForm view={result.view} />;
}

function Frame({ children }: { children: ReactNode }) {
    return (
        <main className="ezil-lock ezil-consent">
            <div className="ezil-lock-wallpaper" aria-hidden="true" />
            <header className="ezil-lock-brand">
                <a href={Routes.HOME} className="rounded-sm text-sm font-semibold tracking-wide text-white/85 transition-colors hover:text-white">
                    EZiL OS
                </a>
            </header>
            {children}
        </main>
    );
}

/** Leaves this session and id.ezil.work's, then signs in again headed back to this same request. */
function SwitchAccount({ authorizationId, label }: { authorizationId: string | null; label: string }) {
    if (!isAuthorizationId(authorizationId)) return null;
    return (
        <form method="post" action="/auth/signout" className="ezil-consent-switch">
            <input type="hidden" name={RETURN_URL_PARAM} value={oauthConsentRoute(authorizationId)} />
            <button type="submit">{label}</button>
        </form>
    );
}

function ConsentNotice({ reason, authorizationId }: { reason: ConsentRefusal; authorizationId: string | null }) {
    const notice = NOTICES[reason];
    return (
        <Frame>
            <section className="ezil-consent-sheet" aria-labelledby="consent-title" data-consent-refusal={reason}>
                <h1 id="consent-title" className="ezil-consent-title">{notice.title}</h1>
                <p role="alert" className="ezil-consent-lede">{notice.body}</p>
                {notice.switchAccount && <SwitchAccount authorizationId={authorizationId} label="Sign out and use another account" />}
            </section>
        </Frame>
    );
}

function ConsentForm({ view }: { view: ConsentView }) {
    const redirect = new URL(view.redirectUri);
    return (
        <Frame>
            <section className="ezil-consent-sheet" aria-labelledby="consent-title">
                {/* You, then the app: the direction the information goes. */}
                <div className="ezil-consent-pair" aria-hidden="true">
                    <span className="ezil-consent-mark ezil-consent-mark-you">{initial(view.account.email)}</span>
                    <span className="ezil-consent-link" />
                    <span className="ezil-consent-mark ezil-consent-mark-app">{initial(view.app.name)}</span>
                </div>

                <h1 id="consent-title" className="ezil-consent-title">
                    <span className="ezil-consent-app">{view.app.name}</span> wants to know who you are
                </h1>
                <p className="ezil-consent-lede">
                    Signed in as <strong data-consent-account>{view.account.email}</strong>
                </p>

                <div className="ezil-consent-card">
                    <h2 className="ezil-consent-label">If you approve, {view.app.name} can</h2>
                    <ul className="ezil-consent-scopes">
                        {view.scopes.map(({ scope, label }) => <li key={scope} data-consent-scope={scope}>{label}</li>)}
                    </ul>

                    <h2 className="ezil-consent-label">Then you go back to</h2>
                    <p className="ezil-consent-uri" data-consent-redirect>
                        <span className="ezil-consent-origin">{redirect.origin}</span>{redirect.pathname === '/' ? '' : redirect.pathname}{redirect.search}
                    </p>
                    <p className="ezil-consent-meta">
                        App ID <span className="ezil-consent-mono" data-consent-app-id>{view.app.id}</span>
                    </p>
                </div>

                <form method="post" action={`${OAUTH_CONSENT_PATH}/decision`} className="ezil-consent-actions">
                    <input type="hidden" name="authorization_id" value={view.authorizationId} />
                    <input type="hidden" name="account" value={view.account.id} />
                    <button type="submit" name="decision" value="deny" className="ezil-consent-deny">Deny</button>
                    <button type="submit" name="decision" value="approve" className="ezil-consent-approve">Approve</button>
                </form>

                <p className="ezil-consent-note">
                    {view.app.name} can’t use your computers or files, and never sees your password.
                </p>
                <SwitchAccount authorizationId={view.authorizationId} label="Not you? Sign out and use another account" />
            </section>
        </Frame>
    );
}
