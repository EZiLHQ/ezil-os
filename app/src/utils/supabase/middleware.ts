import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

import { env } from '@/env';
import { hasOAuthClientClaim } from '@/server/api/oauth-client-token';

import { authCookieOptions, isAuthCookie, isHttpsRequest, isLegacyAuthCookie } from './cookie-options';

/**
 * The session cookie held an app's OAuth token (`client_id`, issued after `/oauth/consent`), which is a credential
 * for that app and never an OS session: an app's server can send any `Cookie` header it likes. Every auth cookie is
 * removed from the request this proxy forwards, so no page, route or `createClient` downstream sees a session, and
 * expired in the response. Other cookies are forwarded untouched. `written` are the auth cookies a refresh during
 * `getSession` just wrote (a refreshed OAuth session is still one), expired as well.
 */
function withoutOAuthSession(request: NextRequest, requestHeaders: Headers, written: Set<string>): NextResponse {
    const names = new Set(written);
    for (const { name } of request.cookies.getAll()) if (isAuthCookie(name)) names.add(name);
    for (const name of names) request.cookies.delete(name);
    const remaining = request.cookies.toString();
    if (remaining) requestHeaders.set('cookie', remaining);
    else requestHeaders.delete('cookie');
    const response = NextResponse.next({ request: { headers: requestHeaders } });
    for (const name of names) response.cookies.set(name, '', { path: '/', maxAge: 0, secure: name.startsWith('__Host-'), sameSite: 'lax' });
    return response;
}

/**
 * Refreshes the Supabase auth session cookie on every request. This is the
 * standard Supabase SSR recipe for Next.js middleware: Server Components
 * can't write cookies, so if we didn't refresh here, a session nearing
 * expiry could go stale mid-render. Route-level auth *gating* (redirecting
 * an unauthenticated visitor to /login) happens separately in each
 * protected layout (see app/computers/layout.tsx)
 * — this function's only job is keeping the session cookie current.
 *
 * Also stamps an `x-pathname` request header with the current path, so a
 * protected layout can build an accurate `returnUrl` back to wherever the
 * unauthenticated visitor was trying to go (see `utils/constants.ts`'s
 * `getReturnUrlQueryParam`).
 */
export async function updateSession(request: NextRequest) {
    // Clone (never mutate) the incoming headers — `request.headers` may be
    // an immutable Headers instance depending on runtime.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-pathname', request.nextUrl.pathname);

    let response = NextResponse.next({ request: { headers: requestHeaders } });
    const secure = isHttpsRequest(request.headers);
    const written = new Set<string>();

    const supabase = createServerClient(
        env.NEXT_PUBLIC_SUPABASE_URL,
        env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
        {
            cookieOptions: authCookieOptions(secure),
            cookies: {
                getAll() {
                    return request.cookies.getAll();
                },
                setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
                    for (const { name, value } of cookiesToSet) {
                        request.cookies.set(name, value);
                        written.add(name);
                    }
                    response = NextResponse.next({ request: { headers: requestHeaders } });
                    for (const { name, value, options } of cookiesToSet) {
                        response.cookies.set(name, value, options);
                    }
                },
            },
        },
    );

    // 🔴 `getSession()`, deliberately, NOT `getUser()`.
    //
    // This function performs no authorization: every protected surface calls
    // `getUser()` itself (`app/computers/layout.tsx`,
    // `createTRPCContext` for `/os` and every tRPC call), and that call is the
    // one that validates the token against the Auth server. What ran here was
    // a SECOND, identical validation of the same token, on the same request,
    // strictly BEFORE the first — middleware completes before a Server
    // Component renders, so the two could never overlap.
    //
    // MEASURED against this project's Supabase instance: `GET /auth/v1/user`
    // is 159ms (median of 7, from the app server). Two in series put ~318ms of
    // pure duplicate network into the TTFB of every authenticated page —
    // roughly half of `/os`'s 571ms.
    //
    // `getSession()` reads the session out of the request cookies and issues a
    // network call ONLY when the access token has expired, which is exactly
    // and only when this function has something to do: Server Components
    // cannot write cookies, so refreshing them here is this middleware's whole
    // purpose. The refreshed cookies are still written through `setAll` above.
    //
    // Supabase's warning about `getSession()` on the server is about TRUSTING
    // the user object it returns; nothing here reads it. The one decision made
    // from it is a refusal: a session whose token carries `client_id` (an
    // app's OAuth token) is removed, never trusted (`withoutOAuthSession`).
    // A forged claim can only sign a request out, never in.
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (token && hasOAuthClientClaim(token)) return withoutOAuthSession(request, requestHeaders, written);

    // On HTTPS the session moved to a `__Host-` cookie. Expire the old
    // default-named ones a browser still carries from before: nothing reads
    // them any more, they hold a refresh token, and they add ~4 KB to every
    // request. Runs once per browser in practice — the next request has none.
    if (secure) {
        for (const { name } of request.cookies.getAll()) {
            if (isLegacyAuthCookie(name)) response.cookies.set(name, '', { path: '/', maxAge: 0 });
        }
    }

    return response;
}
