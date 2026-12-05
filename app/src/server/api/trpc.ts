/**
 * tRPC server setup — context, router/procedure builders, middleware.
 * Fresh boilerplate for this repo (not carried from anywhere): a minimal
 * context (db + Supabase user), a `protectedProcedure` that requires an
 * authenticated user, and superjson as the transformer.
 *
 * Anyone who can sign in may use EZiL OS. There is no allow-list: the invite
 * gate (`ezil_os_access`) was removed when sign-up opened to everyone at
 * os.ezil.org. The table and its rows are left in place, unread.
 *
 * @see https://trpc.io/docs/server/context
 */
import { initTRPC, TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { ZodError } from 'zod';

import type { User } from '@supabase/supabase-js';

import { AUTH0_ISSUER } from '@/server/auth/issuer';
import { db } from '@/server/db';
import { createClient } from '@/utils/supabase/server';
import { notePoolPresence } from '@/server/lib/compute/pool-presence';

import { userFromBearer } from './bearer-auth';
import { cookieSessionUser } from './oauth-client-token';
import {
    authenticateDelegation, delegatedReadsEnabled, delegationBinding, delegationConfig, isDelegationHeader,
    type DelegatedAccount, type DelegatedCall, type DelegationRejection,
} from './delegation-auth';
import { consumeDelegationJti, findDelegatedAccount } from './delegation-store';
import { verifyDelegatedIdentity, verifyDelegation, type VerifiedDelegatedCaller } from './delegation-core';
import {
    EDITOR_DELEGATION_POLICY, editorDelegationBinding, editorDelegationEnabled, type TrpcDelegationRequest,
} from './editor-delegation';
import {
    ONBOARDING_DELEGATION_POLICY, mcpIdentityBootstrapAudience, onboardingDelegationBinding, onboardingDelegationEnabled,
} from './onboarding-delegation';
import {
    MCP_IDENTITY_BOOTSTRAP_POLICY, MCP_IDENTITY_CONSENT_SECONDS, mcpIdentityBootstrapBinding,
} from './mcp-identity-bootstrap';


/**
 * Set for every request that presented `Authorization: EZiL-Delegation`. `rejected` keeps the request marked
 * so the procedure gate refuses everything, public procedures included.
 */
export type DelegationState = { status: 'accepted'; call: DelegatedCall; type?: 'query' | 'mutation' }
    | { status: 'bootstrap'; call: Omit<VerifiedDelegatedCaller, 'userId'>; type: 'mutation' }
    | { status: 'rejected' };

export interface TRPCContext {
    db: typeof db;
    user: User | null;
    headers: Headers;
    delegation?: DelegationState;
    /** Installed only by the verified staging Universe presenter on its computer.start mutation. */
    prepareProfileEditor?: import('@/server/computer-start/start').PrepareProfileEditor;
    /** Set only by that presenter, when its signed op input asked for the private workbench (`forEditor: true`). */
    profileForEditor?: true;
    /**
     * Set only by `/api/shell/desktop` and `/api/shell/code-preview-url` (plain Code open) for the owner's own
     * cookie-session, same-origin staging `intent: 'open'` POST (`isStageFirstPartyOpen`). Never by `/api/trpc`.
     */
    stageRetainedBootOpen?: true;
}

export type { TrpcDelegationRequest };

/** One fixed-category line per delegated decision: never the assertion, header, subject, metadata or a raw error. */
function auditDelegation(procedure: string, outcome: string) {
    console.info(JSON.stringify({ event: 'ezil_delegation', procedure, outcome }));
}

/** Only what the `auth.users` row proves: id and creation time, empty metadata, no email and no role. */
const delegatedUser = (account: DelegatedAccount): User => ({
    id: account.id, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: account.createdAt,
});

async function delegatedContext(headers: Headers, request: TrpcDelegationRequest | undefined): Promise<TRPCContext> {
    let reason: DelegationRejection | undefined;
    if (!request) {
        // A caller that did not hand over the actual request line (any other transport) cannot be bound.
        reason = 'transport';
    } else {
        const bootstrap = mcpIdentityBootstrapAudience(process.env) ? mcpIdentityBootstrapBinding(request) : undefined;
        const editor = editorDelegationEnabled(process.env) ? editorDelegationBinding(request) : undefined;
        const onboarding = onboardingDelegationEnabled(process.env) ? onboardingDelegationBinding(request) : undefined;
        const scoped = editor
            ? { binding: editor, policy: EDITOR_DELEGATION_POLICY }
            : onboarding ? { binding: onboarding, policy: ONBOARDING_DELEGATION_POLICY } : undefined;
        const computer = delegatedReadsEnabled(process.env.EZIL_DELEGATED_COMPUTER_READS);
        // Read per request from process.env, not `@/env`: the pins are optional and absent ones only reject.
        const verifier = {
            config: bootstrap || scoped || computer ? await delegationConfig({
                EZIL_DELEGATION_ISSUER: process.env.EZIL_DELEGATION_ISSUER,
                EZIL_DELEGATION_AUDIENCE: process.env.EZIL_DELEGATION_AUDIENCE,
                EZIL_DELEGATION_PUBLIC_JWKS: process.env.EZIL_DELEGATION_PUBLIC_JWKS,
                EZIL_DELEGATION_CLIENT_IDS: process.env.EZIL_DELEGATION_CLIENT_IDS,
                NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
            }, AUTH0_ISSUER) : undefined,
            now: () => Math.floor(Date.now() / 1000),
            consumeJti: (jti: string, expiresAt: number) => consumeDelegationJti(db, jti, expiresAt),
            findAccount: (identity: Parameters<typeof findDelegatedAccount>[1]) => findDelegatedAccount(db, identity),
        };
        if (bootstrap) {
            const outcome = await verifyDelegatedIdentity(headers, {
                ...verifier, binding: bootstrap, policy: MCP_IDENTITY_BOOTSTRAP_POLICY, enabled: true,
                // The connector uses the same jti for this consent across signer retries.
                consumeJti: (jti, expiresAt) => consumeDelegationJti(db, jti,
                    Math.max(expiresAt, verifier.now() + MCP_IDENTITY_CONSENT_SECONDS)),
            });
            if (outcome.kind === 'verified' && outcome.identity.issuer === 'auth0') return {
                db, user: null, headers,
                delegation: { status: 'bootstrap', call: outcome.caller, type: 'mutation' },
            };
            reason = outcome.kind === 'rejected' ? outcome.reason : 'identity_issuer';
        } else if (scoped) {
            const outcome = await verifyDelegation(headers, { ...verifier, ...scoped, enabled: true });
            if (outcome.kind === 'accepted') return {
                db, user: delegatedUser(outcome.account), headers,
                delegation: { status: 'accepted', call: outcome.caller, type: scoped.binding.type },
            };
            reason = outcome.kind === 'rejected' ? outcome.reason : 'malformed';
        } else {
            const outcome = await authenticateDelegation(headers, {
                ...verifier, enabled: computer, binding: delegationBinding(request),
            });
            if (outcome.kind === 'accepted') {
                return { db, user: delegatedUser(outcome.account), headers, delegation: { status: 'accepted', call: outcome.call } };
            }
            reason = outcome.kind === 'rejected' ? outcome.reason : 'malformed';
        }

    }
    auditDelegation('<context>', `rejected:${reason}`);
    return { db, user: null, headers, delegation: { status: 'rejected' } };
}

/**
 * The one place a request becomes a caller.
 *
 * Three credentials are accepted, and they are mutually exclusive:
 *
 *  - the Supabase session **cookie**, which is how the browser and the desktop
 *    shell authenticate;
 *  - an `Authorization: Bearer <supabase-jwt>` header, which is how `sdk/` and
 *    the `mcp/` connector authenticate, since neither has a cookie jar; and
 *  - an `Authorization: EZiL-Delegation <assertion>` header: the public EZiL MCP reading one person's
 *    computers (`delegation-auth.ts`). It is recognised FIRST and only on `/api/trpc` (`delegationRequest`);
 *    a rejected or unbound one never falls back to the cookie, and the procedure gate below confines an
 *    accepted one to the single procedure and method it names.
 *
 * Everything downstream — every tRPC procedure, and every `/api/shell/*` route,
 * which are transports that resolve through `appRouter.createCaller` — reads
 * `ctx.user` and nothing else, so the credentials converge on ONE `user`
 * here and there is no bearer-specific authorization anywhere.
 *
 * Neither the bearer nor the cookie may carry an app's OAuth token (a
 * `client_id` claim, issued after `/oauth/consent`): both resolve such a token
 * to no user (`oauth-client-token.ts`).
 */
export const createTRPCContext = async (opts: { headers: Headers; delegationRequest?: TrpcDelegationRequest }): Promise<TRPCContext> => {
    if (isDelegationHeader(opts.headers.get('authorization'))) return delegatedContext(opts.headers, opts.delegationRequest);
    const supabase = await createClient();

    const bearerUser = await userFromBearer(supabase, opts.headers);

    const user =
        bearerUser === undefined
            ? await cookieSessionUser(supabase)
            : bearerUser;

    // Elastic warm pool: a signed-in browser request (the /os page and every shell route build this context) says the
    // user is around, so their computer class warms within one replenish pass. Throttled, fire-and-forget. Browser
    // cookie sessions only: a bearer-token client (CLI, MCP, an agent) may call on a timer while nobody is at
    // EZiL OS, and must never hold a spare warm around the clock.
    if (user && bearerUser === undefined) notePoolPresence(db, user.id);

    return { db, user, headers: opts.headers };
};

const t = initTRPC.context<TRPCContext>().create({
    transformer: superjson,
    errorFormatter({ shape, error }) {
        return {
            ...shape,
            data: {
                ...shape.data,
                zodError: error.cause instanceof ZodError ? error.cause.flatten() : null,
            },
        };
    },
});

export const createCallerFactory = t.createCallerFactory;
export const createTRPCRouter = t.router;

const timingMiddleware = t.middleware(async ({ next, path }) => {
    const start = Date.now();
    const result = await next();
    if (process.env.NODE_ENV === 'development') {
        console.log(`[TRPC] ${path} took ${Date.now() - start}ms`);
    }
    return result;
});

/**
 * A delegated request reaches only its named procedure (`proc`, already bound to the
 * request path) and verified operation type. Any other procedure or type, or anything after
 * a rejected assertion is UNAUTHORIZED. Public and protected procedures are both built on this, so a signed
 * call cannot escape through either.
 */
const delegationGate = t.middleware(async ({ ctx, path, type, next }) => {
    const delegation = ctx.delegation;
    if (!delegation) return next();
    if (delegation.status === 'rejected') {
        auditDelegation(path, 'refused:rejected_assertion');
        throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
    if (path !== delegation.call.procedure || type !== (delegation.type ?? 'query')) {
        auditDelegation(path, 'refused:not_allowed');
        throw new TRPCError({ code: 'UNAUTHORIZED' });
    }
    const result = await next();
    auditDelegation(path, result.ok ? 'ok' : `error:${result.error.code}`);
    return result;
});

const baseProcedure = t.procedure.use(delegationGate).use(timingMiddleware);

/** Base procedure — usable unauthenticated (still behind the delegation gate). */
export const publicProcedure = baseProcedure;

/**
 * Requires an authenticated Supabase user; narrows `ctx.user` to non-null.
 * `UNAUTHORIZED` when no credential resolved to a user.
 */
export const protectedProcedure = baseProcedure.use(async ({ ctx, next }) => {
    if (!ctx.user) {
        throw new TRPCError({ code: 'UNAUTHORIZED' });
    }

    return next({
        ctx: {
            user: ctx.user as User,
            db: ctx.db,
        },
    });
});
