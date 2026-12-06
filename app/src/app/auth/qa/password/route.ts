import { type NextRequest, NextResponse } from 'next/server';

import {
    isQaRefusal, isQaStageOrigin, QA_SIGN_IN_PATH, QA_STAGE_ORIGIN, type QaRefusal, qaSignIn, readQaSignInConfig,
} from '@/server/auth/qa-password-consent';
import { isAuthorizationId } from '@/utils/constants';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * `GET|POST /auth/qa/password`: the QA-only staging sign-in into `/oauth/consent` (`server/auth/qa-password-consent.ts`
 * has the rules). A 404 unless the config is exact and the public origin is os-staging, decided before the query or
 * body is read. GET serves a plain HTML form with no script; POST answers with a 303 to exactly the consent page on
 * the stage origin, or back to this form with one fixed error code.
 */

/** Every answer: never cached, framed, indexed or sent on in a Referer; and no script can run in the form. */
const CLOSED = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
} as const;

const notFound = () => new NextResponse('Not Found', { status: 404, headers: CLOSED });

/** What each refusal tells the person. Never the provider's own text. */
const MESSAGES: Record<QaRefusal, string> = {
    invalid_request: 'That request was incomplete. Go back to the app and start signing in again.',
    not_allowed: 'This sign-in is not available for that account or from that page.',
    rate_limited: 'Too many attempts. Wait 15 minutes, then try again.',
    sign_in_failed: 'Sign-in failed. Check the email and password.',
    wrong_account: 'That sign-in belonged to a different account, so it was signed out.',
};

/** The config, only on the stage origin; `null` means this route does not exist. */
function gate(request: NextRequest) {
    const config = readQaSignInConfig();
    return config && isQaStageOrigin(request.headers, request.url) ? config : null;
}

/** One value, exactly: a repeated field is not something this form could have sent. */
function single(values: unknown[]): string | null {
    return values.length === 1 && typeof values[0] === 'string' ? values[0] : null;
}

function redirect(path: string): NextResponse {
    const response = NextResponse.redirect(new URL(path, QA_STAGE_ORIGIN), 303);
    for (const [name, value] of Object.entries(CLOSED)) response.headers.set(name, value);
    return response;
}

/** `authorizationId` passed `isAuthorizationId` (`[A-Za-z0-9_-]`), and `error` is one of the fixed codes. */
function form(authorizationId: string, error: QaRefusal | null): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>QA sign-in · EZiL OS staging</title>
</head>
<body>
<main>
<h1>QA sign-in</h1>
<p>Staging only, for the two pinned QA accounts. After signing in you still choose Approve or Deny on the consent page.</p>
${error ? `<p role="alert" data-qa-error="${error}">${MESSAGES[error]}</p>\n` : ''}<form method="post" action="${QA_SIGN_IN_PATH}">
<input type="hidden" name="authorization_id" value="${authorizationId}">
<p><label>Email <input type="email" name="email" autocomplete="username" required maxlength="320"></label></p>
<p><label>Password <input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label></p>
<p><button type="submit">Sign in</button></p>
</form>
</main>
</body>
</html>
`;
}

/** `GET /auth/qa/password?authorization_id=<id>[&error=<code>]`. A missing, repeated or malformed id is a 404. */
export async function GET(request: NextRequest): Promise<NextResponse> {
    if (!gate(request)) return notFound();
    const params = request.nextUrl.searchParams;
    const authorizationId = single(params.getAll('authorization_id'));
    if (!isAuthorizationId(authorizationId)) return notFound();
    const error = single(params.getAll('error'));
    return new NextResponse(form(authorizationId, isQaRefusal(error) ? error : null), {
        status: 200,
        headers: { ...CLOSED, 'Content-Type': 'text/html; charset=utf-8' },
    });
}

const ALLOW = 'GET, HEAD, OPTIONS, POST';

/**
 * Every other method Next routes. Off (or not the stage), the same 404 as GET and POST: Next's own answers for a
 * method this file left out (an automatic 204 with `Allow` for OPTIONS, 405 for the rest) would show the route exists.
 * On, OPTIONS is a bare 204 with `Allow` and no CORS headers, and PUT, PATCH and DELETE are 405. HEAD is Next's GET.
 */
function otherMethod(request: NextRequest, status: 204 | 405): NextResponse {
    if (!gate(request)) return notFound();
    return new NextResponse(null, { status, headers: { ...CLOSED, Allow: ALLOW } });
}

export async function OPTIONS(request: NextRequest): Promise<NextResponse> {
    return otherMethod(request, 204);
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
    return otherMethod(request, 405);
}

export async function PATCH(request: NextRequest): Promise<NextResponse> {
    return otherMethod(request, 405);
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
    return otherMethod(request, 405);
}

/**
 * `POST /auth/qa/password` with `authorization_id`, `email` and `password`, each exactly once. A refusal returns to
 * the form for that id; with no usable id there is no form to return to, so it lands on `?error=` alone (a 404).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
    const config = gate(request);
    if (!config) return notFound();
    let body: FormData | null = null;
    try { body = await request.formData(); } catch { /* no form: refused below */ }
    const field = (name: string) => single(body?.getAll(name) ?? []);
    const authorizationId = field('authorization_id');

    const result = await qaSignIn(createClient, config, {
        authorizationId,
        email: field('email'),
        password: field('password'),
        fetchSite: request.headers.get('sec-fetch-site'),
        origin: request.headers.get('origin'),
    });
    if (result.kind === 'redirect') return redirect(result.url);
    return redirect(isAuthorizationId(authorizationId)
        ? `${QA_SIGN_IN_PATH}?authorization_id=${authorizationId}&error=${result.reason}`
        : `${QA_SIGN_IN_PATH}?error=${result.reason}`);
}
