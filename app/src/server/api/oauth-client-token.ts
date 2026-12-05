/**
 * The OS API's privilege boundary for tokens minted by EZiL OS's Supabase
 * OAuth 2.1 server.
 *
 * GoTrue issues an app that a person approved on `/oauth/consent` (EZiL Chat,
 * say) an ordinary Supabase access token for that person, with one extra
 * claim: `client_id`, the app's OAuth client id. `auth.getUser(token)` accepts
 * it like any session token and returns the same user row, so without this
 * check the app could call every tRPC procedure and `/api/shell/*` route as
 * the person: start, stop and delete computers, read their desktops.
 * Approving an app on the consent page grants it what that page shows (who
 * you are), not the OS.
 *
 * So the OS API refuses ANY token carrying `client_id`, on both credentials
 * `createTRPCContext` accepts: the bearer and the session cookie (an app's
 * server can send a `Cookie` header as easily as an `Authorization` one).
 * The AI Gateway keeps its own exact `EZIL_ALLOWED_OAUTH_CLIENT_IDS` match;
 * nothing here reads or widens it. `sdk/` and `mcp/` present ordinary session
 * tokens (`signInWithPassword` / `getSession`), which carry no `client_id`.
 *
 * The payload is read, not verified. That is safe in this direction only: a
 * forged claim can make a request be refused, never accepted. Identity still
 * comes from `auth.getUser`.
 *
 * The same check runs centrally in `proxy.ts` (`utils/supabase/middleware.ts`)
 * on every request, server-rendered pages included: a session cookie holding
 * such a token is removed before any page's `createClient` can read it, and
 * a bearer carrying one is answered 401 there. GoTrue sets the claim only on
 * tokens it issues to an OAuth client (`client_id,omitempty` in
 * `internal/tokens/service.go`), so ordinary sessions never carry it.
 *
 * Kept free of `@/server/db` and `@/env` (and of Node-only APIs, for the
 * proxy) so it is directly testable.
 */
import type { User } from '@supabase/supabase-js';

/** A JWT's payload as a JSON object, or `null` when it is not one. Read, not verified. */
function jwtPayload(token: string): Record<string, unknown> | null {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1] || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
    try {
        const binary = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
        const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0))));
        return claims !== null && typeof claims === 'object' && !Array.isArray(claims) ? claims as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/**
 * True when the OS API must refuse this token as a Supabase credential: its
 * payload cannot be read as a JSON object (fail closed: anything Supabase Auth
 * accepts is a JWT), or it has a `client_id` claim, whatever its value (`""`
 * and `null` included).
 */
export function isOAuthClientToken(token: string): boolean {
    const claims = jwtPayload(token);
    return claims === null || Object.hasOwn(claims, 'client_id');
}

/**
 * True only for a readable JWT that carries a `client_id` claim. The proxy uses
 * this narrower test on every request's `Authorization: Bearer`, because other
 * routes accept bearers that are not Supabase JWTs at all (shared secrets, HMAC
 * values); those must pass through untouched to their own checks.
 */
export function hasOAuthClientClaim(token: string): boolean {
    const claims = jwtPayload(token);
    return claims !== null && Object.hasOwn(claims, 'client_id');
}

/** The token of an `Authorization: Bearer <token>` header, or `null` for any other header. */
export function bearerToken(header: string | null): string | null {
    const match = header === null ? null : /^Bearer[ \t]+(\S[^\r\n]*)$/i.exec(header.trim());
    const token = match?.[1]?.trim();
    return token ? token : null;
}

/** The slice of a Supabase server client the cookie path needs. */
export interface CookieSessionReader {
    auth: {
        getUser(): Promise<{ data: { user: User | null } }>;
        getSession(): Promise<{ data: { session: { access_token: string } | null } }>;
    };
}

/**
 * The session cookie's user, or `null`. `getUser()` validates the session
 * against Supabase Auth (refreshing it first when needed); the token it used
 * is then the stored session's, which is checked for `client_id`. A user with
 * no readable session token is refused rather than trusted.
 */
export async function cookieSessionUser(supabase: CookieSessionReader): Promise<User | null> {
    const { data } = await supabase.auth.getUser();
    if (!data.user) return null;
    const token = (await supabase.auth.getSession()).data.session?.access_token;
    if (!token || isOAuthClientToken(token)) return null;
    return data.user;
}
