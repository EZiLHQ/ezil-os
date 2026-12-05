import Link from 'next/link';
import type { Viewport } from 'next';
import { cookies } from 'next/headers';

import { auth0Enabled } from '@/server/auth/auth0';
import { readBillingConfig } from '@/server/billing/config';
import { embeddedWorkReturn, workAccountNotice } from '@/utils/assignment-work-auth';
import { RETURN_URL_PARAM, Routes, safeReturnUrl } from '@/utils/constants';
import { LockClock } from './lock-clock';
import { decodeLoginReturn, LOGIN_RETURN_COOKIE } from './return-cookie';

/** Shown instead of the sign-in button when EZiL ID is not configured here. */
const UNAVAILABLE = 'Sign-in is unavailable right now. Please try again later or contact contact@ezil.work.';

// The lock screen scrolls with the Android keyboard; the desktop keeps its
// separate overlay policy from the root layout.
export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
    interactiveWidget: 'resizes-content',
};

/**
 * What a failed sign-in says. The `error` query value is matched against known
 * codes and never shown itself: it can carry provider text, and anyone can put
 * anything in a link to this page.
 */
function noticeFor(error: string | string[] | undefined): string | null {
    if (error === undefined) return null;
    if (error === 'auth_callback_failed') return 'Sign-in did not finish. Please try again.';
    if (error === 'email_unverified') {
        return 'The email address on this EZiL ID is not verified yet. Open the verification link EZiL ID emailed you, then choose Continue with EZiL ID again. Wrong account? Sign out and use another one below.';
    }
    if (error === 'account_conflict') return 'This email is already linked to a different EZiL ID. Contact contact@ezil.work.';
    if (error === 'auth0_disabled') return UNAVAILABLE;
    if (error === workAccountNotice) return 'This assignment needs the EZiL ID you use on Universe. Sign in with that account to continue.';
    if (error === 'consent_account_required') {
        return 'Apps can only use an EZiL OS account that already exists. Sign in to EZiL OS on its own first, then try the app again.';
    }
    return 'We could not sign you in. Please try again.';
}

/** The destination a "Sign out and use another account" left behind, if any (see `./return-cookie`). */
async function keptReturnUrl(): Promise<string | undefined> {
    try {
        return decodeLoginReturn((await cookies()).get(LOGIN_RETURN_COOKIE)?.value);
    } catch {
        return undefined;
    }
}

/**
 * `/login` — the lock screen.
 *
 * Drawn as a computer waiting for its owner: the desktop's own "Horizon"
 * wallpaper, the time, a profile picture and one button. "Continue with EZiL
 * ID" (Auth0 at id.ezil.work, `/auth/auth0/*`) is the only way in: it signs in
 * an existing account and creates a new one, so there is nothing to choose
 * between. Supabase-hosted Google OAuth and email/password sign-in are not
 * offered. Without the Auth0 settings this page says sign-in is unavailable;
 * it never falls back to another method.
 *
 * The profile picture is a generic silhouette, never the visitor's: this page
 * does not look anyone up (see the next note), so it has no one to show.
 *
 * 🔴 The logo below is a plain `<a href={Routes.HOME}>`, NOT a `<Link>`.
 * `/` now redirects an authenticated visitor into `Routes.OS`, and `/os`
 * only boots on a real document load (see `page.tsx` at the root and
 * `login/entry-contract.test.ts`). A Next `<Link>` here would turn that
 * redirect into an App Router soft navigation, which never executes `/os`'s
 * `<script src>` tags — the exact dead-page defect this repo already fixed
 * once for the sign-in path. Keep this an `<a>`; `entry-contract.test.ts`
 * fails if it becomes a `<Link>` again.
 *
 * 🔴 THIS PAGE NEVER REDIRECTS. `/` and every protected page send visitors
 * here; if this page bounced a signed-in user anywhere — to `/`, to `/os`, to
 * `/computers` — a page that sends them back would make the two chase each
 * other until the browser shows ERR_TOO_MANY_REDIRECTS. `open-access.test.ts`
 * pins the absence of a redirect here.
 */
export default async function LoginPage({
    searchParams,
}: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const params = await searchParams;
    // Narrowed here, at the edge, so the value carried through EZiL ID and
    // back to the browser (and into the sign-out form) can only ever be a path
    // on this origin. See `safeReturnUrl`. A `returnUrl` in the link wins over
    // one kept across a sign-out, and both are narrowed alike.
    const returnUrl = safeReturnUrl(params[RETURN_URL_PARAM] ?? await keptReturnUrl());
    const useAuth0 = auth0Enabled();
    const notice = useAuth0 ? noticeFor(params.error) : UNAVAILABLE;
    // The wrong account for an embedded assignment: Continue asks id.ezil.work for the account instead of reusing the
    // one it already holds. `/auth/auth0/login` honours this only for that same return.
    const chooseAccount = params.error === workAccountNotice && embeddedWorkReturn(returnUrl) !== null;

    return (
        <main className="ezil-lock">
            <div className="ezil-lock-wallpaper" aria-hidden="true" />

            <header className="ezil-lock-brand">
                <a href={Routes.HOME} className="rounded-sm text-sm font-semibold tracking-wide text-white/85 transition-colors hover:text-white">
                    EZiL OS
                </a>
            </header>

            <LockClock />

            <section className="ezil-lock-profile" aria-labelledby="lock-title">
                <div className="ezil-lock-avatar" aria-hidden="true">
                    <svg viewBox="0 0 64 64" className="h-[82%] w-[82%] text-white/75">
                        <circle cx="32" cy="23" r="12" fill="currentColor" />
                        <path d="M8 64c0-14 10.7-24 24-24s24 10 24 24z" fill="currentColor" />
                    </svg>
                </div>

                <h1 id="lock-title" className="ezil-lock-title">
                    Your computer awaits.
                </h1>
                <p className="mt-1.5 text-center text-small text-white/65">
                    Sign in with your EZiL ID.
                </p>

                {notice && (
                    <p role="alert" className="ezil-lock-error">
                        {notice}
                    </p>
                )}

                {/* A plain link: the route handler's 302s are document loads. */}
                {useAuth0 && (
                    <div className="ezil-lock-auth">
                        <a className="ezil-lock-google" href={`/auth/auth0/login?${new URLSearchParams({ ...(chooseAccount ? { prompt: 'login' } : {}), returnUrl })}`}>
                            Continue with EZiL ID
                        </a>
                    </div>
                )}

                {/*
                  Leaves id.ezil.work's session, whose account Continue would otherwise
                  pick again (a refused, unverified one included), and comes back here
                  still headed for the same page. A plain same-origin form POST: it needs
                  no OS session, no JavaScript, and is the document load `/auth/signout`
                  answers with a 303. Shown with a refusal, which is when id.ezil.work's
                  account is the problem; the plain lock screen keeps its height
                  (e2e/login-layout.mjs, short desktop).
                */}
                {useAuth0 && notice && (
                    <form method="post" action="/auth/signout" className="flex w-full flex-col items-center">
                        <input type="hidden" name={RETURN_URL_PARAM} value={returnUrl} />
                        <button
                            type="submit"
                            aria-describedby="switch-account-hint"
                            className="mt-1 inline-flex min-h-11 max-w-full items-center justify-center rounded-md p-2 text-[0.8125rem] text-white/70 transition-colors hover:text-white"
                        >
                            Sign out and use another account
                        </button>
                        <span id="switch-account-hint" className="sr-only">
                            Signs this browser out of EZiL ID so you can choose an account.
                        </span>
                    </form>
                )}
            </section>

            <footer className="ezil-lock-footer">
                By continuing, you agree to our{' '}
                <Link
                    href="/terms"
                    className="underline decoration-white/30 underline-offset-2 transition-colors hover:text-white"
                >
                    Terms
                </Link>{' '}
                and acknowledge our{' '}
                <Link
                    href="/privacy"
                    className="underline decoration-white/30 underline-offset-2 transition-colors hover:text-white"
                >
                    Privacy Policy
                </Link>
                .
                {readBillingConfig().pricingPageEnabled && (
                    <>
                        {' '}
                        <a href="/pricing" className="underline decoration-white/30 underline-offset-2 transition-colors hover:text-white">Plans</a>
                    </>
                )}
            </footer>
        </main>
    );
}
