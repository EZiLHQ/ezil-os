/**
 * The builder's own computer's AI credential while Universe Profile Builder drives its editor (os-staging only: the
 * profile-tools route is a 404 anywhere else, and the route's `configured()` pins the staging Worker).
 *
 * A builder who never signed in to OS in a browser has no AI member row and no pushed credential, so the editor's model
 * calls fail (`os_session_missing`). When the profile chat drives the editor (an editor start, an editor status check, a
 * chat send), OS treats the EZiL ID token the presenter already verified as the sign-in proof, as the browser bridge does:
 * - enroll the account with the bridge's own `enrollAiMember(userId, sub)` (Free credits included, idempotent);
 * - mint a short-lived access token through the bridge's magic-link guards (`auth/linked-session.ts`), whose session is
 *   revoked before the token is used;
 * - push it to THAT user's computer exactly as a desktop open does (`lib/ai-credential.ts` `pushOwnedAiCredential`).
 * The token is cached per process until 15 minutes before its exp (at most half its life), so a turn normally costs one
 * Worker POST and no mint.
 *
 * 🔴 Fail closed and never in the op's way: `renew` never throws, and any doubt means no push. The subject is this
 * request's verified presenter subject, passed explicitly; the account must still be linked to exactly that subject. The
 * computer id comes only from a procedure that already proved ownership (`operations.ts` hooks).
 * 🔴 Logs fixed codes only (`event`, `trigger`, `outcome`, `minted`, `revoked`, `enroll`): never a token, OTP, email,
 * subject, or user, computer, session or sandbox id.
 *
 * Free of `@/server/db` and `@/env`: the route injects the dependencies.
 */
import { AI_ENROLL_SQL_REFUSALS, AI_ENROLL_UNAVAILABLE, isAiEnrollRefusal, type AiEnrollCode, type AiEnrollResult } from '@/server/auth/ai-enrollment';
import { readAccessTokenClaims, type AiCredentialPushResult } from '@/server/lib/ai-credential';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';

export type ProfileAiTrigger = 'editor_start' | 'editor_status' | 'chat_send';
export type ProfileAiOutcome = 'not_configured' | 'not_due' | 'backoff' | 'account_unbound' | 'enroll_refused' | 'enroll_unavailable'
    | 'mint_failed' | 'mint_unusable' | 'pushed' | 'not_stored' | 'push_skipped' | 'push_failed' | `worker_http_${number}` | 'failed';

/** `subject`: this request's verified presenter subject. `computerId`: proven the user's own by the op's procedure. */
export interface ProfileAiContext { userId: string; subject: string; computerId: string }
export interface ProfileAiAccount { email: string | null; auth0Sub: string | null; ezilRole: string | null }
export interface ProfileAiMint { accessToken: string; revoked: boolean }

export interface ProfileAiCredentialDeps {
    /** The whole path is wired (staging presenter, staging Worker, Worker secret, Supabase keys). No I/O. */
    configured(): boolean;
    /** `aiEnrollmentConfigured`. No I/O. */
    enrollmentConfigured(): boolean;
    /** `readLinkedAiAccount`. */
    readAccount(userId: string): Promise<ProfileAiAccount | null>;
    /** `enrollAiMember(userId, sub)`: source 'auth0', so the guarded SQL re-checks the subject. */
    enroll(userId: string, sub: string): Promise<AiEnrollResult>;
    /** `enqueueFreeAiCreditsFor`: memoized, never throws. */
    enqueueFree(userId: string): Promise<void>;
    /** `mintLinkedAccessToken`. */
    mint(account: { userId: string; email: string; sub: string }): Promise<ProfileAiMint>;
    /** `pushOwnedAiCredential` with the owner's plan and pending-credit reads. */
    push(userId: string, sandboxName: string, token: string): Promise<AiCredentialPushResult>;
    now(): number;
    log(line: string): void;
}

/** How long a chat send waits for its renewal before it is dispatched anyway (the route races this budget). */
export const PROFILE_AI_CREDENTIAL_SEND_BUDGET_MS = 3_000;
/** A token is pushed only with at least this much life left (the Worker itself requires 30 s). */
const MIN_LEFT_MS = 2 * 60_000;
/** Renew this long before exp, or at half the token's life if that is sooner. */
const RENEW_MARGIN_MS = 15 * 60_000;
const RETRY_MS = 30_000;
/** A definite enrollment refusal (the member is not eligible) is not retried sooner than this. */
const REFUSED_RETRY_MS = 10 * 60_000;
/** editor.status renews at most this often per computer: often while not ready (the readiness deadlock), rarely once ready. */
const STATUS_NOT_READY_MS = 60_000;
const STATUS_READY_MS = 10 * 60_000;
/** Each map is cleared when it reaches this many entries (as `enqueueFreeAiCreditsFor`'s memo is). */
const MAX_ENTRIES = 1_000;

const ENROLL_CODES: ReadonlySet<string> = new Set<string>([...AI_ENROLL_SQL_REFUSALS, ...AI_ENROLL_UNAVAILABLE, 'unknown_refusal']);

interface Cached { subject: string; token: string; expiresAt: number; renewAt: number }
interface Report { io: boolean; minted: boolean; revoked: boolean | null; enroll: AiEnrollCode | 'ok' | null }
type Acquired = { token: string } | { failure: ProfileAiOutcome };
interface Fresh { token?: string; failure?: ProfileAiOutcome; minted: boolean; revoked: boolean | null; enroll: AiEnrollCode | 'ok' | null }

/** Per user: the last usable minted token (the same one already stored in the computer's Durable Object). */
const tokens = new Map<string, Cached>();
/** Per user: the one acquisition in flight (single-flight for enroll and mint). */
const inflight = new Map<string, { subject: string; promise: Promise<Fresh> }>();
/** Per user: no new enroll or mint before this time. */
const retryAt = new Map<string, number>();
/** Per sandbox: when a renewal last ran (editor.status throttle). */
const attemptedAt = new Map<string, number>();

function put<V>(map: Map<string, V>, key: string, value: V): void {
    if (!map.has(key) && map.size >= MAX_ENTRIES) map.clear();
    map.set(key, value);
}

export function resetProfileAiCredentialForTests(): void {
    tokens.clear();
    inflight.clear();
    retryAt.clear();
    attemptedAt.clear();
}

function pushOutcome(result: AiCredentialPushResult | undefined): ProfileAiOutcome {
    if (result?.ok === true) return result.stored ? 'pushed' : 'not_stored';
    if (result && 'skipped' in result && result.skipped) return 'push_skipped';
    const error = result && 'error' in result ? result.error : undefined;
    return typeof error === 'string' && /^worker_http_\d{3}$/.test(error) ? error as ProfileAiOutcome : 'push_failed';
}

export function createProfileAiCredential(deps: ProfileAiCredentialDeps) {
    /** The account check, enrollment, mint and token check. Writes the cache and the backoff; never pushes. */
    async function fresh({ userId, subject }: ProfileAiContext): Promise<Fresh> {
        const out: Fresh = { minted: false, revoked: null, enroll: null };
        const account = await deps.readAccount(userId);
        if (!account || account.auth0Sub !== subject || typeof account.email !== 'string' || account.email === '') {
            tokens.delete(userId);
            return { ...out, failure: 'account_unbound' };
        }
        const stop = (failure: ProfileAiOutcome, retryMs: number): Fresh => {
            put(retryAt, userId, deps.now() + retryMs);
            tokens.delete(userId);
            return { ...out, failure };
        };
        if (typeof account.ezilRole !== 'string' || account.ezilRole === '') {
            // A role-less token is never minted: the Gateway refuses it (no_ezil_role) and pushAiCredential skips it.
            if (!deps.enrollmentConfigured()) {
                out.enroll = 'disabled';
                return stop('enroll_unavailable', RETRY_MS);
            }
            const enrolled = await deps.enroll(userId, subject);
            if (enrolled?.ok !== true) {
                const code = enrolled && 'code' in enrolled && ENROLL_CODES.has(enrolled.code) ? enrolled.code : null;
                const refused = code !== null && isAiEnrollRefusal(code);
                out.enroll = code;
                return refused ? stop('enroll_refused', REFUSED_RETRY_MS) : stop('enroll_unavailable', RETRY_MS);
            }
            out.enroll = 'ok';
        }
        let minted: ProfileAiMint;
        try {
            minted = await deps.mint({ userId, email: account.email, sub: subject });
        } catch {
            put(retryAt, userId, deps.now() + RETRY_MS);
            return { ...out, failure: 'mint_failed' };
        }
        out.minted = true;
        out.revoked = typeof minted?.revoked === 'boolean' ? minted.revoked : null;
        const now = deps.now();
        const claims = typeof minted?.accessToken === 'string' ? readAccessTokenClaims(minted.accessToken) : null;
        if (!claims || claims.sub !== userId || typeof claims.ezilRole !== 'string' || claims.expiresAt - now < MIN_LEFT_MS) {
            // Discarded: its session is already revoked.
            put(retryAt, userId, now + RETRY_MS);
            return { ...out, failure: 'mint_unusable' };
        }
        put(tokens, userId, { subject, token: minted.accessToken, expiresAt: claims.expiresAt,
            renewAt: claims.expiresAt - Math.min(RENEW_MARGIN_MS, (claims.expiresAt - now) / 2) });
        retryAt.delete(userId);
        return { ...out, token: minted.accessToken };
    }

    /** A token to push: the cached one until its renewAt, else a fresh one (joined if in flight), within the backoff. */
    async function acquire(ctx: ProfileAiContext, report: Report): Promise<Acquired> {
        const { userId, subject } = ctx;
        const stillUsable = () => {
            const cached = tokens.get(userId);
            return cached && cached.subject === subject && cached.expiresAt - deps.now() >= MIN_LEFT_MS ? cached.token : null;
        };
        const now = deps.now();
        const cached = tokens.get(userId);
        if (cached && cached.subject === subject && now < cached.renewAt) return { token: cached.token };
        if (now < (retryAt.get(userId) ?? 0)) {
            const token = stillUsable();
            return token ? { token } : { failure: 'backoff' };
        }
        let flight = inflight.get(userId);
        if (flight && flight.subject !== subject) return { failure: 'backoff' };
        const started = flight === undefined;
        if (!flight) {
            report.io = true;
            const created = { subject, promise: fresh(ctx) };
            flight = created;
            put(inflight, userId, created);
            created.promise.finally(() => { if (inflight.get(userId) === created) inflight.delete(userId); }).catch(() => undefined);
        }
        const result = await flight.promise;
        if (started) Object.assign(report, { minted: result.minted, revoked: result.revoked, enroll: result.enroll });
        if (result.token) return { token: result.token };
        if (result.failure === 'mint_failed' || result.failure === 'mint_unusable') {
            const token = stillUsable();
            if (token) return { token };
        }
        return { failure: result.failure ?? 'failed' };
    }

    /**
     * Renew the credential of `ctx.computerId` for `trigger`. editor.status runs at most every 60 s while not ready and
     * every 10 minutes once ready (per computer); an editor start (which also enqueues the Free receipt) and a chat send
     * always run. Never throws; the outcome is for tests and the one log line.
     */
    async function renew(ctx: ProfileAiContext, trigger: ProfileAiTrigger, opts: { ready?: boolean } = {}): Promise<ProfileAiOutcome> {
        const report: Report = { io: false, minted: false, revoked: null, enroll: null };
        let outcome: ProfileAiOutcome = 'failed';
        try {
            if (!deps.configured()) return (outcome = 'not_configured');
            if (!ctx?.userId || !ctx.subject || !ctx.computerId) return (outcome = 'failed');
            const sandbox = deriveGuacamoleSandboxId(ctx.userId, ctx.computerId);
            const now = deps.now();
            if (trigger === 'editor_status') {
                const last = attemptedAt.get(sandbox);
                if (last !== undefined && now - last < (opts.ready === true ? STATUS_READY_MS : STATUS_NOT_READY_MS)) return (outcome = 'not_due');
            }
            // Before any await, so concurrent polls of one computer run once.
            put(attemptedAt, sandbox, now);
            if (trigger === 'editor_start') {
                report.io = true;
                await Promise.resolve().then(() => deps.enqueueFree(ctx.userId)).catch(() => undefined);
            }
            const acquired = await acquire(ctx, report);
            if ('failure' in acquired) return (outcome = acquired.failure);
            report.io = true;
            return (outcome = pushOutcome(await deps.push(ctx.userId, sandbox, acquired.token)));
        } catch {
            return (outcome = 'failed');
        } finally {
            if (report.io) {
                try {
                    deps.log(JSON.stringify({ event: 'ezil_universe_profile_ai_credential', trigger, outcome,
                        minted: report.minted, revoked: report.revoked, enroll: report.enroll }));
                } catch { /* logging never fails the renewal */ }
            }
        }
    }

    return { renew };
}
