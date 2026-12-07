/**
 * `/auth/qa/password`: a QA-only native sign-in for exactly two pinned synthetic staging accounts, so they can reach
 * `/oauth/consent` for EZiL Chat without EZiL ID. Contract: `.receipts/chat-qa-pair-stage-20261206/ROUTE-CONTRACT.md`.
 *
 * 🔴 Default OFF. The route is a 404 unless all of this holds, read per request before anything else:
 *   - `EZIL_QA_PASSWORD_SIGNIN` is exactly `enabled`;
 *   - the consent config is exact (`readConsentConfig`);
 *   - `NEXT_PUBLIC_SUPABASE_URL` is exactly the pinned preview issuer, both at runtime and as built into this image
 *     (`@/env`, which Next inlines at build time and `createClient` really uses);
 *   - `EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS` is exactly two distinct `<lower-uuid>=<lower-email>` pairs
 *     (`readQaSignInConfig`);
 *   - the request's public origin is exactly os-staging (`isQaStageOrigin`).
 * `deploy/aws/os-staging/render-env.py` refuses the two keys in production and refuses partial or loose values.
 *
 * What it never does: sign anyone up, create, link or enroll an account, or write metadata. The accounts must already
 * carry `ezil_role` and Gateway membership; the consent page applies its own member, owner, client and scope checks,
 * and the account still has to click Approve. Its only destination is `/oauth/consent?authorization_id=<id>`.
 */
import 'server-only';

import { env as builtEnv } from '@/env';
import { isAuthorizationId, oauthConsentRoute } from '@/utils/constants';
import { ownedPublicOrigin } from '@/utils/forwarded';
import type { createClient } from '@/utils/supabase/server';

import { type ConsentConfig, readConsentConfig } from './oauth-consent';

export const QA_PREVIEW_ISSUER = 'https://13-203-99-168.sslip.io';
export const QA_STAGE_ORIGIN = 'https://os-staging.ezil.work';
export const QA_SIGN_IN_PATH = '/auth/qa/password';

/** Canonical lower-case RFC 9562 UUID (as GoTrue writes user ids) and a lower-case address. `render-env.py` mirrors both. */
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOWER_EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

export interface QaAccount { id: string; email: string }
export interface QaSignInConfig { consent: ConsentConfig; accounts: readonly [QaAccount, QaAccount] }

/**
 * The QA sign-in config, or `null` (the route does not exist) when any part is missing or not exact. `builtIssuer` is
 * the issuer `createClient` contacts: `@/env`'s `NEXT_PUBLIC_SUPABASE_URL`, inlined when the image was built. An image
 * built for another issuer stays off even under the staging app.env, whose runtime value alone would pass.
 */
export function readQaSignInConfig(
    env: Record<string, string | undefined> = process.env,
    builtIssuer: string | undefined = builtEnv.NEXT_PUBLIC_SUPABASE_URL,
): QaSignInConfig | null {
    if (env.EZIL_QA_PASSWORD_SIGNIN !== 'enabled') return null;
    const consent = readConsentConfig(env);
    if (!consent || env.NEXT_PUBLIC_SUPABASE_URL !== QA_PREVIEW_ISSUER || builtIssuer !== QA_PREVIEW_ISSUER) return null;
    const entries = (env.EZIL_QA_PASSWORD_SIGNIN_ACCOUNTS ?? '').split(',');
    if (entries.length !== 2) return null;
    const accounts: QaAccount[] = [];
    for (const entry of entries) {
        const [id, email, extra] = entry.split('=');
        if (extra !== undefined || !id || !email || !LOWER_UUID.test(id) || !LOWER_EMAIL.test(email)) return null;
        accounts.push({ id, email });
    }
    const [a, b] = accounts as [QaAccount, QaAccount];
    if (a.id === b.id || a.email === b.email) return null;
    return { consent, accounts: [a, b] };
}

/** The public origin the browser used is exactly os-staging, derived as the other stage-only auth routes do. */
export function isQaStageOrigin(headers: Pick<Headers, 'get'>, fallback: string): boolean {
    return ownedPublicOrigin(headers, fallback) === QA_STAGE_ORIGIN;
}

export type QaRefusal = 'invalid_request' | 'not_allowed' | 'rate_limited' | 'sign_in_failed' | 'wrong_account';
export const QA_REFUSALS: readonly QaRefusal[] = ['invalid_request', 'not_allowed', 'rate_limited', 'sign_in_failed', 'wrong_account'];

export function isQaRefusal(value: unknown): value is QaRefusal {
    return typeof value === 'string' && (QA_REFUSALS as readonly string[]).includes(value);
}

/**
 * The SSR cookie client (`createClient`, as `login/actions.ts` uses), typed from it rather than restated, so this file
 * names the password sign-in exactly once: the call in `qaSignIn`, which `entry-contract.test.ts` pins.
 */
export interface QaSignInClient { auth: Awaited<ReturnType<typeof createClient>>['auth'] }

const WINDOW_MS = 15 * 60_000;
const PER_ACCOUNT = 5;
const TOTAL = 10;
/** Per-instance fixed windows: one per allowlisted account plus one total, so the map never holds more than three keys. */
const windows = new Map<string, { count: number; start: number }>();

/** Admits one GoTrue attempt if neither the account's window nor the total window is full; a refusal counts nowhere. */
function admit(accountId: string, now: number): boolean {
    const limits: [string, number][] = [[`account:${accountId}`, PER_ACCOUNT], ['total', TOTAL]];
    const live = (key: string) => {
        const window = windows.get(key);
        return window && now - window.start < WINDOW_MS ? window : null;
    };
    if (limits.some(([key, max]) => (live(key)?.count ?? 0) >= max)) return false;
    for (const [key] of limits) {
        const window = live(key);
        if (window) window.count += 1;
        else windows.set(key, { count: 1, start: now });
    }
    return true;
}

/** Test-only: drop all windows. */
export function resetQaRateLimitForTests(): void {
    windows.clear();
}

export interface QaSignInInput {
    /** Each form field as sent exactly once, or `null` (absent or repeated). */
    authorizationId: string | null;
    email: string | null;
    password: string | null;
    /** `Sec-Fetch-Site` and `Origin` as sent. */
    fetchSite: string | null;
    origin: string | null;
    now?: number;
}

/** `url` is the consent path; the route resolves it on the stage origin. */
export type QaSignInResult = { kind: 'redirect'; url: string } | { kind: 'refused'; reason: QaRefusal };

/** A browser form POST from the stage origin itself; stricter than `proxy.ts`, which lets header-less requests pass. */
function sameOrigin(fetchSite: string | null, origin: string | null): boolean {
    const site = fetchSite?.trim().toLowerCase();
    if (site) return site === 'same-origin';
    return origin === QA_STAGE_ORIGIN;
}

/**
 * The POST, in the contract's order. `client` builds the SSR cookie client (`createClient`, as `login/actions.ts`
 * uses); it is called only after the allowlist and the rate limit have passed, so nobody else ever reaches GoTrue.
 */
export async function qaSignIn(client: () => Promise<QaSignInClient>, config: QaSignInConfig, input: QaSignInInput): Promise<QaSignInResult> {
    const refused = (reason: QaRefusal): QaSignInResult => ({ kind: 'refused', reason });
    if (!sameOrigin(input.fetchSite, input.origin)) return refused('not_allowed');
    if (!isAuthorizationId(input.authorizationId)) return refused('invalid_request');
    if (typeof input.email !== 'string' || typeof input.password !== 'string') return refused('invalid_request');
    if (input.password.length < 1 || input.password.length > 1024) return refused('invalid_request');
    const email = input.email.trim().toLowerCase();
    const account = config.accounts.find(a => a.email === email);
    if (!account) return refused('not_allowed');
    if (!admit(account.id, input.now ?? Date.now())) return refused('rate_limited');

    let supabase: QaSignInClient;
    try {
        supabase = await client();
        const { error } = await supabase.auth.signInWithPassword({ email: account.email, password: input.password });
        if (error) return refused('sign_in_failed');
    } catch {
        return refused('sign_in_failed');
    }

    let user: { id: string; email?: string } | null = null;
    try {
        const { data, error } = await supabase.auth.getUser();
        if (!error) user = data.user;
    } catch { /* no session Supabase Auth vouches for */ }
    if (!user || user.id !== account.id || user.email !== account.email) {
        try { await supabase.auth.signOut({ scope: 'local' }); } catch { /* still refused */ }
        return refused('wrong_account');
    }
    return { kind: 'redirect', url: oauthConsentRoute(input.authorizationId) };
}
