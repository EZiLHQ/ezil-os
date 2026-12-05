/**
 * `Auth0Error` on its own, with no `next/headers` or cookie import: `./auth0` re-exports it, and the server-only
 * session helpers (`./supabase-admin`, `./linked-session`) take it from here so they never reach a request's cookies.
 */
export type Auth0ErrorCode = 'auth0_disabled' | 'invalid_transaction' | 'state_mismatch' | 'token_exchange_failed'
    | 'invalid_id_token' | 'email_unverified' | 'account_conflict' | 'session_failed' | 'auth0_failed'
    /** A silent refresh for an embedded assignment answered for another account (`assignment/work-return`). */
    | 'assignment_account'
    /** A sign-in started from `/oauth/consent` for an EZiL ID with no linked, confirmed OS account (`bridgeExistingAuth0Identity`). */
    | 'consent_account_required';

export class Auth0Error extends Error {
    constructor(readonly code: Auth0ErrorCode) { super(code); }
}
