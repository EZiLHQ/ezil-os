/**
 * `/oauth/consent` — where a person already signed in to EZiL OS lets EZiL
 * Chat, registered on this project's Supabase OAuth 2.1 server, know who they
 * are. GoTrue sends the browser here with `?authorization_id=` after Chat's
 * `/oauth/authorize`; this module decides what the page may show and what
 * Approve and Deny may do. `page.tsx` and `decision/route.ts` only render and
 * redirect.
 *
 * 🔴 Default OFF, and off unless the whole stage config is present and exact
 * (`readConsentConfig`, read per request):
 *   - `EZIL_OAUTH_CONSENT_ENABLED` is exactly `true`;
 *   - `EZIL_OAUTH_CONSENT_CLIENT_ID` is the Chat OAuth client's UUID, in
 *     canonical lower-case form;
 *   - `EZIL_OAUTH_CONSENT_REDIRECT_URI` is exactly `CHAT_OAUTH_CALLBACK`.
 * Anything missing or different and the page and the decision POST are 404
 * (any other method on the decision URL is Next's 405). The callback is also
 * pinned here, so pointing consent anywhere else is a code change, not a
 * setting.
 *
 * What it never does: sign anyone up, create or link an account, enroll an
 * AI member, or grant credits. An unauthenticated visitor is sent to the
 * existing `/login` with this page as the return, and the Auth0 callback then
 * lets only an already-linked account through (`bridgeExistingAuth0Identity`).
 * It imports nothing from the Auth0 bridge, the Supabase admin client, AI
 * enrollment or billing (`oauth-consent.test.ts` pins that).
 *
 * Fail closed, in this order, before anything is shown or followed:
 *   1. the authorization id has the strict shape (`isAuthorizationId`), so it
 *      cannot steer auth-js's unencoded `/oauth/authorizations/<id>` request;
 *   2. Supabase Auth vouches for the session (`getUser`, never the cookie alone);
 *   3. the account is an EZiL member: `app_metadata.ezil_role` set and well
 *      formed, and not suspended, as read fresh by `getUser`;
 *   4. GoTrue's answer is one of two shapes:
 *      - details naming THIS account as the owner, exactly the configured
 *        Chat client, exactly the configured callback, a usable app name, and
 *        only the scopes in `CONSENT_SCOPES`; or
 *      - only `{ redirect_url }`: GoTrue's prior-consent auto-approval
 *        (v2.197 `authorize.go`), which it grants only for the same user,
 *        client and scopes. Followed only as the exact callback carrying
 *        exactly one bounded `code` and one bounded `state`
 *        (`callbackRedirect`), nothing else.
 * Approve and Deny repeat every step, then also require the account the page
 * was shown for, and a `redirect_url` that is exactly the callback with the
 * parameters that decision produces.
 *
 * The person's session in the details request is the one `getUser` checked:
 * auth-js reads both from the same cookie session.
 */
import 'server-only';

import type { User } from '@supabase/supabase-js';

import { getReturnUrlQueryParam, isAuthorizationId, oauthConsentRoute, Routes } from '@/utils/constants';

/** EZiL Chat's OAuth callback: the one redirect URI consent may send anyone to. */
export const CHAT_OAUTH_CALLBACK = 'https://chat.ezil.work/auth/callback';

/** A canonical lower-case RFC 9562 UUID (versions 1–8, RFC variant), as GoTrue writes client ids. */
const CLIENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface ConsentConfig {
    clientId: string;
    redirectUri: typeof CHAT_OAUTH_CALLBACK;
}

/** The stage consent config, or `null` (consent does not exist) when any part is missing or not exact. */
export function readConsentConfig(env: Record<string, string | undefined> = process.env): ConsentConfig | null {
    if (env.EZIL_OAUTH_CONSENT_ENABLED !== 'true') return null;
    const clientId = env.EZIL_OAUTH_CONSENT_CLIENT_ID;
    if (typeof clientId !== 'string' || !CLIENT_UUID.test(clientId)) return null;
    if (env.EZIL_OAUTH_CONSENT_REDIRECT_URI !== CHAT_OAUTH_CALLBACK) return null;
    return { clientId, redirectUri: CHAT_OAUTH_CALLBACK };
}

/** The only scopes an app may ask for here, with what each lets it see. Anything else refuses the request. */
export const CONSENT_SCOPES = {
    openid: 'Confirm which EZiL account is yours',
    email: 'See your email address',
    profile: 'See your name and profile picture',
} as const satisfies Record<string, string>;
export type ConsentScope = keyof typeof CONSENT_SCOPES;

/** What GoTrue's role claim may look like. Its values are set by the AI enrollment SQL, never here. */
const EZIL_ROLE = /^[a-z][a-z0-9_-]{0,63}$/;

export type ConsentRefusal =
    | 'invalid_request' // the id, account or decision in the request is malformed
    | 'expired' // GoTrue has no such pending request for this session
    | 'wrong_account' // the request belongs to another account, or the page was shown for one
    | 'no_access' // this account has no EZiL membership (`ezil_role`) or is suspended
    | 'not_allowed' // not the configured client, callback or scopes, or a redirect that is not exactly the callback
    | 'already_granted' // Deny on a request GoTrue already approved from an earlier consent
    | 'not_saved'; // GoTrue did not record the decision, or answered with an unexpected destination

export const CONSENT_REFUSALS: readonly ConsentRefusal[] = [
    'invalid_request', 'expired', 'wrong_account', 'no_access', 'not_allowed', 'already_granted', 'not_saved',
];

export function isConsentRefusal(value: unknown): value is ConsentRefusal {
    return typeof value === 'string' && (CONSENT_REFUSALS as readonly string[]).includes(value);
}

export interface ConsentView {
    authorizationId: string;
    account: { id: string; email: string };
    app: { id: string; name: string };
    redirectUri: string;
    scopes: { scope: ConsentScope; label: string }[];
}

type Result<T> = Promise<{ data: T | null; error: unknown }>;

/** The slice of a Supabase server client this needs (stubbable without mocking a module). */
export interface ConsentClient {
    auth: {
        getUser(): Promise<{ data: { user: User | null }; error: unknown }>;
        oauth: {
            getAuthorizationDetails(authorizationId: string): Result<unknown>;
            approveAuthorization(authorizationId: string, options: { skipBrowserRedirect: true }): Result<unknown>;
            denyAuthorization(authorizationId: string, options: { skipBrowserRedirect: true }): Result<unknown>;
        };
    };
}

/** `sign_in` carries the (already validated) id the sign-in returns to. */
type SignIn = { kind: 'sign_in'; authorizationId: string };
type Refused = { kind: 'refused'; reason: ConsentRefusal };
/** GoTrue's prior-consent redirect, already reduced to the exact callback; `accountId` is the session it was checked on. */
type PriorConsent = { kind: 'redirect'; url: string; accountId: string };
export type ConsentLoad = SignIn | Refused | PriorConsent | { kind: 'consent'; view: ConsentView };
export type ConsentDecision = SignIn | Refused | { kind: 'redirect'; url: string };

/** The existing EZiL OS sign-in, returning to this exact consent URL afterwards. */
export function consentSignInUrl(authorizationId: string): string {
    return `${Routes.LOGIN}?${getReturnUrlQueryParam(oauthConsentRoute(authorizationId))}`;
}

const text = (value: unknown, max: number): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max) return null;
    for (let i = 0; i < trimmed.length; i += 1) {
        const code = trimmed.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return null;
    }
    return trimmed;
};

const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** GoTrue's authorization code, and the state Chat chose (URL-unreserved plus base64's `+/=`), each bounded. */
const CODE = /^[A-Za-z0-9._~-]{1,512}$/;
const STATE = /^[A-Za-z0-9._~+/=-]{1,1024}$/;

type CallbackKind = 'code' | 'denied';

/**
 * A GoTrue `redirect_url`, accepted only as exactly the configured callback: https, that origin and path, no
 * credentials, no fragment (not even an empty one), and exactly these parameters, each once:
 *   - `code`: `code` and `state` (prior consent, and Approve);
 *   - `denied`: `error=access_denied` and `state`, optionally one bounded `error_description` (Deny).
 * The callback has no query of its own, so every parameter is GoTrue's. Anything else is `null`.
 */
export function callbackRedirect(value: unknown, config: ConsentConfig, kind: CallbackKind): string | null {
    const raw = text(value, 4096);
    if (raw === null || raw !== value || raw.includes('#')) return null;
    let url: URL;
    try { url = new URL(raw); } catch { return null; }
    if (url.protocol !== 'https:' || url.username || url.password || `${url.origin}${url.pathname}` !== config.redirectUri) return null;
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length) return null;
    const params = url.searchParams;
    if (!STATE.test(params.get('state') ?? '')) return null;
    if (kind === 'code') {
        return keys.length === 2 && CODE.test(params.get('code') ?? '') ? url.href : null;
    }
    const description = params.get('error_description');
    const allowed = keys.every(key => key === 'error' || key === 'state' || key === 'error_description');
    return allowed && params.get('error') === 'access_denied' && (description === null || text(description, 512) !== null) ? url.href : null;
}

function memberRefusal(user: User): ConsentRefusal | null {
    const metadata = record(user.app_metadata);
    const role = metadata?.ezil_role;
    if (typeof role !== 'string' || !EZIL_ROLE.test(role)) return 'no_access';
    if (metadata?.suspended === true) return 'no_access';
    return null;
}

function scopesFrom(value: unknown): ConsentView['scopes'] | null {
    if (typeof value !== 'string') return null;
    const names = value.split(' ').filter(Boolean);
    if (names.length === 0 || new Set(names).size !== names.length) return null;
    const scopes: ConsentView['scopes'] = [];
    for (const name of names) {
        if (!Object.hasOwn(CONSENT_SCOPES, name)) return null;
        scopes.push({ scope: name as ConsentScope, label: CONSENT_SCOPES[name as ConsentScope] });
    }
    return scopes;
}

async function signedInMember(client: ConsentClient, authorizationId: string): Promise<{ user: User; email: string } | ConsentLoad> {
    let user: User | null = null;
    try {
        const { data, error } = await client.auth.getUser();
        if (!error) user = data.user;
    } catch { /* no session Supabase Auth vouches for */ }
    if (!user) return { kind: 'sign_in', authorizationId };
    const refusal = memberRefusal(user);
    if (refusal) return { kind: 'refused', reason: refusal };
    const email = text(user.email, 320);
    if (email === null) return { kind: 'refused', reason: 'no_access' };
    return { user, email };
}

/** Steps 1–4 of the module comment: what the page may show or follow, or why not. */
export async function loadConsent(client: ConsentClient, config: ConsentConfig, authorizationId: unknown): Promise<ConsentLoad> {
    if (!isAuthorizationId(authorizationId)) return { kind: 'refused', reason: 'invalid_request' };
    const member = await signedInMember(client, authorizationId);
    if ('kind' in member) return member;

    let details: Record<string, unknown> | null = null;
    try {
        const { data, error } = await client.auth.oauth.getAuthorizationDetails(authorizationId);
        if (!error) details = record(data);
    } catch { /* unreachable Auth server: nothing to show */ }
    if (!details) return { kind: 'refused', reason: 'expired' };

    if (!Object.hasOwn(details, 'authorization_id')) {
        // Prior consent: exactly `{ redirect_url }`, followed only as the exact callback with one code and state.
        if (Object.keys(details).length !== 1 || !Object.hasOwn(details, 'redirect_url')) return { kind: 'refused', reason: 'expired' };
        const url = callbackRedirect(details.redirect_url, config, 'code');
        return url === null ? { kind: 'refused', reason: 'not_allowed' } : { kind: 'redirect', url, accountId: member.user.id };
    }
    if (details.authorization_id !== authorizationId) return { kind: 'refused', reason: 'expired' };

    const owner = record(details.user);
    if (!owner || owner.id !== member.user.id) return { kind: 'refused', reason: 'wrong_account' };

    const app = record(details.client);
    const appName = text(app?.name, 100);
    const scopes = scopesFrom(details.scope);
    if (app?.id !== config.clientId || details.redirect_uri !== config.redirectUri || appName === null || scopes === null) {
        return { kind: 'refused', reason: 'not_allowed' };
    }

    return {
        kind: 'consent',
        view: {
            authorizationId,
            account: { id: member.user.id, email: member.email },
            app: { id: config.clientId, name: appName },
            redirectUri: config.redirectUri,
            scopes,
        },
    };
}

/**
 * Approve or Deny, re-checked from scratch: the same steps as `loadConsent`, plus the account the page was shown
 * for (`account`, the form's hidden field) must still be the signed-in one. A request GoTrue already approved from an
 * earlier consent is followed on Approve (exactly as the page would) and never on Deny, which must not carry a code.
 */
export async function decideConsent(
    client: ConsentClient, config: ConsentConfig, authorizationId: unknown, account: unknown, decision: unknown,
): Promise<ConsentDecision> {
    if (!isAuthorizationId(authorizationId) || (decision !== 'approve' && decision !== 'deny') || typeof account !== 'string') {
        return { kind: 'refused', reason: 'invalid_request' };
    }
    const loaded = await loadConsent(client, config, authorizationId);
    if (loaded.kind === 'sign_in' || loaded.kind === 'refused') return loaded;
    const accountId = loaded.kind === 'redirect' ? loaded.accountId : loaded.view.account.id;
    if (account !== accountId) return { kind: 'refused', reason: 'wrong_account' };
    if (loaded.kind === 'redirect') {
        return decision === 'approve' ? { kind: 'redirect', url: loaded.url } : { kind: 'refused', reason: 'already_granted' };
    }

    let data: unknown = null;
    try {
        const act = decision === 'approve' ? client.auth.oauth.approveAuthorization : client.auth.oauth.denyAuthorization;
        const result = await act.call(client.auth.oauth, authorizationId, { skipBrowserRedirect: true });
        if (!result.error) data = result.data;
    } catch { /* not recorded */ }
    const url = callbackRedirect(record(data)?.redirect_url, config, decision === 'approve' ? 'code' : 'denied');
    return url === null ? { kind: 'refused', reason: 'not_saved' } : { kind: 'redirect', url };
}
