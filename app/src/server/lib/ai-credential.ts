import { createHash, createHmac } from 'node:crypto';

import { deriveGuacamoleSandboxId, type CloudflareGuacamoleConfig } from './cloudflare-guacamole-provider';

/**
 * EZiL AI credential push: the server half of the Worker's `/ai/v1/*` proxy
 * (`worker/src/ai-proxy.ts`, `docs/AI-GATEWAY.md`).
 *
 * The chat extension in a computer calls `ai.ezil.work` through the Worker,
 * which forwards with the signed-in user's Supabase **access** token. This
 * module delivers that token to the computer's Durable Object over
 * `POST /sandbox/:name/ai-credential`, on desktop/Code open (`previewUrl`,
 * `codePreviewUrl`) and every activity beat (`reportActivity`). Failed pushes
 * leave the previous credential usable only until its own expiry.
 *
 * On os-staging the Universe profile route is a second source
 * (`universe-profile/ai-credential.ts`): while Profile Builder drives the
 * builder's own editor, it pushes an access token minted from the verified
 * EZiL ID sign-in (`auth/linked-session.ts`) through `pushOwnedAiCredential`.
 *
 * 🔴 Only the access token leaves this server. The refresh token never does:
 * Supabase rotates refresh tokens, and a second refresher (the Worker) would
 * trip reuse detection and sign the user out of the OS.
 *
 * 🔴 Never throws and never logs the token: a failed push only means the next
 * AI call in that computer answers "session missing" until the next beat.
 */

/** Refresh the cookie session first when it has less than this left, so the pushed token outlives the next beat. */
export const AI_CREDENTIAL_REFRESH_BEFORE_MS = 5 * 60_000;

/** `t=<ms>,v1=<hex>` over `${ts}.POST./sandbox/<id>/ai-credential.<sha256(body)>`, matching the Worker. */
export function mintAiCredentialSignature(secret: string, sandboxName: string, body: string, now: number = Date.now(), method: 'POST' | 'DELETE' = 'POST'): string {
    const bodyHash = createHash('sha256').update(body, 'utf8').digest('hex');
    const payload = `${now}.${method}./sandbox/${sandboxName}/ai-credential.${bodyHash}`;
    return `t=${now},v1=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

export interface AccessTokenClaims {
    sub: string;
    /** Milliseconds. */
    expiresAt: number;
    ezilRole: string | null;
}

/**
 * Read (not verify) an access token's claims. Used only to decide whether a
 * push is worth sending — identity always comes from `supabase.auth.getUser`,
 * and the gateway verifies the token itself on every call.
 */
export function readAccessTokenClaims(token: string): AccessTokenClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
        if (typeof claims.sub !== 'string' || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return null;
        const appMetadata = claims.app_metadata as Record<string, unknown> | undefined;
        const role = appMetadata?.ezil_role;
        return { sub: claims.sub, expiresAt: claims.exp * 1000, ezilRole: typeof role === 'string' ? role : null };
    } catch {
        return null;
    }
}

/** The subset of a Supabase server client this module uses (injectable for tests). */
export interface SessionSource {
    auth: {
        getSession(): Promise<{ data: { session: { access_token: string } | null } }>;
        refreshSession(): Promise<{ data: { session: { access_token: string } | null }; error: unknown }>;
    };
}

/**
 * The cookie session's access token for `userId` (already authenticated by
 * `getUser()` upstream), refreshed first when it is close to expiry. `null`
 * when the caller authenticated with a bearer (SDK/MCP clients run no
 * desktop), when there is no session, or when it belongs to someone else.
 */
export async function currentAccessToken(
    userId: string,
    headers: Headers,
    supabase: SessionSource,
    now: number = Date.now(),
): Promise<string | null> {
    if (headers.get('authorization') !== null) return null;
    let token = (await supabase.auth.getSession()).data.session?.access_token ?? null;
    if (token === null) return null;
    let claims = readAccessTokenClaims(token);
    if (claims === null || claims.sub !== userId) return null;
    if (claims.expiresAt - now < AI_CREDENTIAL_REFRESH_BEFORE_MS) {
        const refreshed = await supabase.auth.refreshSession();
        const next = refreshed.error ? null : (refreshed.data.session?.access_token ?? null);
        if (next === null) return claims.expiresAt > now ? token : null;
        token = next;
        claims = readAccessTokenClaims(token);
        if (claims === null || claims.sub !== userId) return null;
    }
    return claims.expiresAt > now ? token : null;
}

export type AiCredentialPushResult =
    | { ok: true; stored: boolean }
    | { ok: false; skipped?: 'no_session' | 'no_ezil_role' | 'not_configured'; error?: string };

/**
 * Push `accessToken` to the Worker for `sandboxName`. Skipped (no request) when
 * the provider is unconfigured, there is no HMAC secret (the Worker refuses
 * unsigned pushes), or the token has no `app_metadata.ezil_role` (the gateway
 * would refuse it with 401 `no_ezil_role`).
 *
 * `includedModels` travels in the same signed body: the models the owner's plan
 * includes (`billing/v3/ai-models.ts`; `null` = every model). Left out when
 * `undefined` (the plan could not be read), so the Worker keeps its list. `creditsPending` is a separate trusted
 * owner receipt answer; null explicitly means unreadable, while omission preserves the legacy stored answer.
 */
export async function pushAiCredential(
    config: CloudflareGuacamoleConfig,
    hmacSecret: string,
    sandboxName: string,
    accessToken: string | null,
    fetchImpl: typeof fetch = fetch,
    includedModels?: readonly string[] | null,
    creditsPending?: boolean | null,
): Promise<AiCredentialPushResult> {
    if (!config.isConfigured || !hmacSecret) return { ok: false, skipped: 'not_configured' };
    if (accessToken === null) return { ok: false, skipped: 'no_session' };
    if (readAccessTokenClaims(accessToken)?.ezilRole == null) return { ok: false, skipped: 'no_ezil_role' };

    const body = JSON.stringify({ accessToken, ...(includedModels === undefined ? {} : { includedModels }),
        ...(creditsPending === undefined ? {} : { creditsPending }) });
    const endpoint = `${config.workerUrl.replace(/\/$/, '')}/sandbox/${encodeURIComponent(sandboxName)}/ai-credential`;
    try {
        const res = await fetchImpl(endpoint, {
            method: 'POST',
            redirect: 'manual',
            headers: {
                'content-type': 'application/json',
                'x-ezil-signature': mintAiCredentialSignature(hmacSecret, sandboxName, body),
            },
            body,
            // A Durable Object storage write; short, because desktop start awaits it.
            signal: AbortSignal.timeout(5_000),
        });
        const text = await res.text().catch(() => '');
        let data: { ok?: unknown; stored?: unknown; error?: unknown } = {};
        try {
            data = text ? (JSON.parse(text) as typeof data) : {};
        } catch {
            // An edge error page; only its status is reported.
        }
        if (!res.ok || data.ok !== true) {
            // `ai_proxy_disabled` (404) is an operator's choice, not a failure worth a warning.
            const error = `worker_http_${res.status}`;
            if (res.status !== 404) {
                console.warn('[ai-credential] push rejected', { sandboxName, status: res.status, error });
            }
            return { ok: false, error };
        }
        return { ok: true, stored: data.stored === true };
    } catch {
        const error = 'push_failed';
        console.warn('[ai-credential] push failed (non-fatal)', { sandboxName, error });
        return { ok: false, error };
    }
}

/** The plan and pending-credit reads signed into a push (`aiIncludedModelsFor`, `aiCreditsPendingFor`). */
export interface AiCredentialPlanReads {
    includedModels?: () => Promise<readonly string[] | null | undefined>;
    /** Trusted owner-scoped receipt read; an unreadable result signs null. No callback keeps legacy omission. */
    creditsPending?: () => Promise<boolean | undefined>;
}

function syncFailed(sandboxName: string): AiCredentialPushResult {
    console.warn('[ai-credential] sync failed (non-fatal)', { sandboxName, error: 'sync_failed' });
    return { ok: false, error: 'sync_failed' };
}

/**
 * Push a token that is already this sandbox owner's (`syncAiCredential`'s cookie session, or the Universe profile
 * route's linked-session mint), with the plan list and pending-credit answer in the same signed body. Both are read
 * only for a push that will be sent (configured, and the token has `ezil_role`): a plan read that fails is unknown
 * (left out, so the Worker keeps its list), a pending read that fails signs null. Never throws.
 */
export async function pushOwnedAiCredential(params: AiCredentialPlanReads & {
    config: CloudflareGuacamoleConfig;
    hmacSecret: string;
    sandboxName: string;
    token: string | null;
    fetchImpl?: typeof fetch;
}): Promise<AiCredentialPushResult> {
    try {
        if (!params.config.isConfigured || !params.hmacSecret) return { ok: false, skipped: 'not_configured' };
        const canPush = params.token !== null && readAccessTokenClaims(params.token)?.ezilRole != null;
        const [models, pending] = await Promise.all([
            canPush && params.includedModels ? Promise.resolve().then(() => params.includedModels!()).catch(() => undefined) : undefined,
            canPush && params.creditsPending ? Promise.resolve().then(() => params.creditsPending!()).then(value => value ?? null).catch(() => null) : undefined,
        ]);
        return await pushAiCredential(params.config, params.hmacSecret, params.sandboxName, params.token, params.fetchImpl, models, pending);
    } catch {
        return syncFailed(params.sandboxName);
    }
}

/**
 * `currentAccessToken` + `pushOwnedAiCredential`, for the router. Never throws.
 * `includedModels` (`aiIncludedModelsFor`) is read only for a push that will be
 * sent; a read that rejects counts as unknown and leaves the Worker's list.
 */
export async function syncAiCredential(params: AiCredentialPlanReads & {
    config: CloudflareGuacamoleConfig;
    hmacSecret: string;
    sandboxName: string;
    userId: string;
    headers: Headers;
    supabase: () => Promise<SessionSource>;
    fetchImpl?: typeof fetch;
}): Promise<AiCredentialPushResult> {
    try {
        if (!params.config.isConfigured || !params.hmacSecret) return { ok: false, skipped: 'not_configured' };
        const token = await currentAccessToken(params.userId, params.headers, await params.supabase());
        return await pushOwnedAiCredential({
            config: params.config, hmacSecret: params.hmacSecret, sandboxName: params.sandboxName, token, fetchImpl: params.fetchImpl,
            includedModels: params.includedModels, creditsPending: params.creditsPending,
        });
    } catch {
        return syncFailed(params.sandboxName);
    }
}

/**
 * Computers the plan refresh reaches: opened (`last_opened_at`, stamped at most hourly while the owner is present)
 * within this. A browser push's token lives an hour, so a computer whose token can still be usable was stamped
 * within two hours; the third is margin. Reaching an older one stores a list that restricts and grants nothing.
 */
export const AI_PLAN_REFRESH_OPENED_WITHIN_MS = 3 * 60 * 60_000;
/** Computers one refresh pass takes at most. */
export const AI_PLAN_REFRESH_LIMIT = 500;
/**
 * Passes (sweep minutes) in which every eligible computer is reached when passes finish, well inside the plan's 30
 * minutes. Holds for up to `15 * 500 - 32` (7,468) eligible computers; beyond that a rotation takes
 * ceil((N + 32) / 500) passes (logged).
 */
export const AI_PLAN_REFRESH_ROTATION_PASSES = 15;
/** The whole pass, listing and plan reads included; it runs beside the sweep's 40 s outbox drain. */
export const AI_PLAN_REFRESH_BUDGET_MS = 20_000;
const AI_PLAN_PUSH_TIMEOUT_MS = 5_000;
const AI_PLAN_REFRESH_CONCURRENCY = 8;
/**
 * Rows a pass reaches even when every push hangs to its timeout (8 in flight, four 5 s pushes each in 20 s), while
 * the listing and plan reads are quick. Steps never go below it, and each rotation shifts by it (`aiPlanRefreshSlice`).
 */
export const AI_PLAN_REFRESH_MIN_REACH = AI_PLAN_REFRESH_CONCURRENCY * Math.floor(AI_PLAN_REFRESH_BUDGET_MS / AI_PLAN_PUSH_TIMEOUT_MS);

export type AiPlanPushResult = { ok: true; stored: boolean } | { ok: false; error: string };

/**
 * The plan alone, signed exactly as a credential push but with no token: the Worker stores the list by its signed
 * time and never touches the credential (`putAiModelAccess`). `now` is when the plan was read, so a browser beat that
 * read it later wins. Optional pending-credit metadata uses the same signed body. Never throws and never logs the list.
 */
export async function pushAiPlan(
    config: CloudflareGuacamoleConfig,
    hmacSecret: string,
    sandboxName: string,
    includedModels: readonly string[] | null,
    signal: AbortSignal,
    fetchImpl: typeof fetch = fetch,
    now: number = Date.now(),
    creditsPending?: boolean | null,
): Promise<AiPlanPushResult> {
    const body = JSON.stringify({ includedModels, ...(creditsPending === undefined ? {} : { creditsPending }) });
    const endpoint = `${config.workerUrl.replace(/\/$/, '')}/sandbox/${encodeURIComponent(sandboxName)}/ai-credential`;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), AI_PLAN_PUSH_TIMEOUT_MS);
    try {
        const res = await fetchImpl(endpoint, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/json', 'x-ezil-signature': mintAiCredentialSignature(hmacSecret, sandboxName, body, now) },
            body,
            signal: AbortSignal.any([signal, timeout.signal]),
        });
        const data = await res.json().catch(() => ({})) as { ok?: unknown; planStored?: unknown };
        // A Worker older than the plan refresh refuses a body without a token (400): logged, and the browser beat still works.
        if (!res.ok || data.ok !== true) return { ok: false, error: `worker_http_${res.status}` };
        return { ok: true, stored: data.planStored === true };
    } catch {
        return { ok: false, error: 'push_failed' };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Where pass `pass` starts in the stable (by id) order of `eligible` computers, and how many it takes (all, up to the
 * limit). Over `passes` passes the start moves on by N + MIN_REACH rows in near-equal steps of at most the limit, so:
 * - passes that finish chain without a gap: any `passes` in a row (15 for N up to 7,468) reach every computer;
 * - each rotation lands `AI_PLAN_REFRESH_MIN_REACH` rows past the last, so rows a slow pass never reached lead a later
 *   one: even when every pass reaches only that minimum, every computer is reached within
 *   `passes * (ceil(ceil((N + MIN_REACH) / passes) / MIN_REACH) + 1)` passes. Rows that hang every time cannot starve
 *   the ones after them.
 *
 * Rotation rather than a running filter: no table says a Cloudflare computer still runs without a provider call, and
 * its compute session closes 15 minutes after the last browser beat, exactly when this refresh is needed. Stopped
 * computers in the window cost a push each, never another computer's turn.
 */
export function aiPlanRefreshSlice(eligible: number, pass: number): { start: number; take: number; passes: number } {
    if (!(eligible > 0)) return { start: 0, take: 0, passes: 0 };
    const reach = AI_PLAN_REFRESH_MIN_REACH;
    const passes = Math.max(AI_PLAN_REFRESH_ROTATION_PASSES, Math.ceil((eligible + reach) / AI_PLAN_REFRESH_LIMIT));
    const p = Math.max(0, Math.floor(pass));
    const rotation = Math.floor(p / passes);
    const start = (Math.floor((p % passes) * (eligible + reach) / passes) + ((rotation % eligible) * reach) % eligible) % eligible;
    return { start, take: Math.min(AI_PLAN_REFRESH_LIMIT, eligible), passes };
}

/** The refresh's computers: live ones opened within `AI_PLAN_REFRESH_OPENED_WITHIN_MS`, in one stable order (by id). */
export interface AiPlanRefreshSource {
    count: () => Promise<number>;
    page: (offset: number, limit: number) => Promise<readonly { userId: string; computerId: string }[]>;
}

export interface AiPlanRefreshCounts {
    /** Computers eligible this pass; `computers` of them were taken. */
    eligible: number;
    computers: number;
    pushed: number;
    stored: number;
    /** The owner's plan could not be read: nothing is sent, and the Worker's list ages out as before. */
    unknown: number;
    failed: number;
}

/**
 * The server half of plan freshness, for active work with no browser (the per-minute billing sweep): each pass takes
 * its slice of the recently opened computers (`aiPlanRefreshSlice`), and each gets its owner's current list from `includedModelsFor` (`aiIncludedModelsFor`, the start gate's
 * effective plan). It sends no token, reads no session, and records no activity, presence, lease or meter. A plan
 * read that fails sends nothing (never `null`, which is every model). Bounded by `AI_PLAN_REFRESH_BUDGET_MS`; never throws.
 */
export async function refreshAiPlans(params: {
    config: CloudflareGuacamoleConfig;
    hmacSecret: string;
    computers: AiPlanRefreshSource;
    /** This sweep's index (its minute): which slice of the computers it takes (`aiPlanRefreshSlice`). */
    pass: number;
    includedModelsFor: (userId: string) => Promise<readonly string[] | null | undefined>;
    creditsPendingFor?: (userId: string) => Promise<boolean | undefined>;
    fetchImpl?: typeof fetch;
    budgetMs?: number;
}): Promise<AiPlanRefreshCounts> {
    const counts: AiPlanRefreshCounts = { eligible: 0, computers: 0, pushed: 0, stored: 0, unknown: 0, failed: 0 };
    if (!params.config.isConfigured || !params.hmacSecret) return counts;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), params.budgetMs ?? AI_PLAN_REFRESH_BUDGET_MS);
    // One deadline from the start: it bounds the listing too, so a database that never answers cannot hold the sweep.
    const deadline = new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
    const pass = async () => {
        const eligible = await params.computers.count();
        if (abort.signal.aborted) return;
        counts.eligible = eligible;
        if (eligible > AI_PLAN_REFRESH_LIMIT * AI_PLAN_REFRESH_ROTATION_PASSES - AI_PLAN_REFRESH_MIN_REACH) {
            console.warn('[ai-credential] plan refresh rotation exceeds its passes', { eligible });
        }
        const { start, take } = aiPlanRefreshSlice(eligible, params.pass);
        const listed = take === 0 ? [] : [...await params.computers.page(start, take)];
        // Wrap round to the front for the rest of the slice.
        if (listed.length < take && start > 0 && !abort.signal.aborted) {
            listed.push(...await params.computers.page(0, Math.min(take - listed.length, start)));
        }
        if (abort.signal.aborted) return;
        counts.computers = listed.length;
        // Each owner's plan is read once, and its pushes are signed at that read: a beat that read it later wins.
        const plans = new Map<string, { readAt: number; plan: Promise<readonly string[] | null | undefined>; pending: Promise<boolean | null | undefined> }>();
        const queue = [...listed];
        const work = async () => {
            for (let next = queue.shift(); next !== undefined && !abort.signal.aborted; next = queue.shift()) {
                const { userId, computerId } = next;
                let read = plans.get(userId);
                if (!read) {
                    read = { readAt: Date.now(), plan: params.includedModelsFor(userId).catch(() => undefined),
                        pending: params.creditsPendingFor ? Promise.resolve().then(() => params.creditsPendingFor!(userId)).then(value => value ?? null).catch(() => null) : Promise.resolve(undefined) };
                    plans.set(userId, read);
                }
                const [includedModels, creditsPending] = await Promise.all([read.plan, read.pending]);
                if (includedModels === undefined) { counts.unknown++; continue; }
                if (abort.signal.aborted) break;
                const result = await pushAiPlan(params.config, params.hmacSecret, deriveGuacamoleSandboxId(userId, computerId),
                    includedModels, abort.signal, params.fetchImpl, read.readAt, creditsPending);
                if (result.ok) {
                    counts.pushed++;
                    if (result.stored) counts.stored++;
                } else counts.failed++;
            }
        };
        await Promise.all(Array.from({ length: AI_PLAN_REFRESH_CONCURRENCY }, work));
    };
    try {
        await Promise.race([pass(), deadline]);
    } catch {
        console.warn('[ai-credential] plan refresh unavailable');
    } finally {
        clearTimeout(timer);
        abort.abort();
    }
    // A snapshot: a push the deadline cut short may still settle after this returns.
    const result = { ...counts };
    if (result.unknown > 0 || result.failed > 0) console.warn('[ai-credential] plan refresh incomplete', result);
    return result;
}

/** Signed deletion, even when the proxy kill switch is off. No bearer needed. */
export async function deleteAiCredential(
    config: CloudflareGuacamoleConfig,
    hmacSecret: string,
    sandboxName: string,
    signal: AbortSignal,
    fetchImpl: typeof fetch = fetch,
): Promise<void> {
    try {
        if (!config.isConfigured || !hmacSecret || signal.aborted) return;
        const endpoint = `${config.workerUrl.replace(/\/$/, '')}/sandbox/${encodeURIComponent(sandboxName)}/ai-credential`;
        const response = await fetchImpl(endpoint, {
            method: 'DELETE',
            headers: { 'x-ezil-signature': mintAiCredentialSignature(hmacSecret, sandboxName, '', Date.now(), 'DELETE') },
            redirect: 'manual',
            signal,
        });
        await response.body?.cancel();
    } catch {
        // Logout must succeed even if storage, transport or credentials are unavailable.
    }
}

export const AI_LOGOUT_TIMEOUT_MS = 3_000;

/** One total deadline covers identity lookup, computer listing and all parallel deletes. */
export async function revokeAiCredentialsOnSignout(params: {
    config: CloudflareGuacamoleConfig;
    hmacSecret: string;
    getUserId: () => Promise<string | null>;
    listComputerIds: (userId: string) => Promise<string[]>;
    fetchImpl?: typeof fetch;
}): Promise<void> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        if (!params.config.isConfigured || !params.hmacSecret) return;
        const deadline = new Promise<void>((resolve) => {
            timer = setTimeout(() => { abort.abort(); resolve(); }, AI_LOGOUT_TIMEOUT_MS);
        });
        const revoke = async () => {
            const userId = await params.getUserId();
            if (!userId || abort.signal.aborted) return;
            const ids = await params.listComputerIds(userId);
            if (abort.signal.aborted) return;
            await Promise.all(ids.map((id) => deleteAiCredential(
                params.config, params.hmacSecret, deriveGuacamoleSandboxId(userId, id), abort.signal, params.fetchImpl,
            )));
        };
        await Promise.race([revoke(), deadline]);
    } catch {
        // Neither Supabase nor database errors may prevent cookie removal.
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        abort.abort();
    }
}
