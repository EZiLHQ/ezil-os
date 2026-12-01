import type { User } from '@supabase/supabase-js';
import { after } from 'next/server';

import { db } from '@/server/db';
import { getSession } from '@/server/agent-session/store';
import { createCaller } from '@/server/api/root';
import type { TRPCContext } from '@/server/api/trpc';
import { consumeDelegationJti, findDelegatedAccount, readLinkedAiAccount } from '@/server/api/delegation-store';
import { editorDelegationEnabled } from '@/server/api/editor-delegation';
import { aiEnrollmentConfigured, enrollAiMember } from '@/server/auth/ai-enrollment';
import { verifyRetainedIdTokenForAudience } from '@/server/auth/auth0';
import { ensureMcpAuth0Account } from '@/server/auth/auth0-account';
import { mintLinkedAccessToken } from '@/server/auth/linked-session';
import { createAdminClient } from '@/server/auth/supabase-admin';
import { enqueueFreeAiCreditsFor } from '@/server/billing/ai-balance';
import { aiCreditsPendingFor } from '@/server/billing/ai-credits-pending';
import { getBillingDeps } from '@/server/billing/deps';
import { aiIncludedModelsFor } from '@/server/billing/v3/ai-models';
import { BROWSER_OBSERVE_PROCEDURE, BROWSER_STAGING_OS, BROWSER_STAGING_WORKER, PROFILE_BROWSER_PROCEDURE } from '@/server/browser-observe/contract';
import { readSmallBody } from '@/server/browser-observe/receiver';
import { stagingBrowserObserve, stagingProfileBrowserOpen } from '@/server/browser-observe/staging';
import { BROWSER_OPEN_PROCEDURE } from '@/server/browser-open/contract';
import { stagingBrowserOpen } from '@/server/browser-open/staging';
import { pushOwnedAiCredential } from '@/server/lib/ai-credential';
import { resolveCloudflareGuacamoleConfig } from '@/server/lib/cloudflare-guacamole-provider';
import { createProfileAiCredential, PROFILE_AI_CREDENTIAL_SEND_BUDGET_MS, type ProfileAiTrigger } from '@/server/universe-profile/ai-credential';
import { handleProfileTools, MAX_BODY_BYTES } from '@/server/universe-profile/endpoint';
import { admitProfileEditor } from '@/server/universe-profile/editor-admission';
import type { ProfileAiCredentialHooks, ReceiverReply } from '@/server/universe-profile/operations';
import { PRESENTER_ISSUER, presenterConfig, presenterEnabled, verifyPresenter } from '@/server/universe-profile/presenter';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/** The OAuth-client slot of every control row and idempotency key this endpoint writes: Universe staging, never ''. */
const CLIENT_ID = PRESENTER_ISSUER;

/**
 * The profile AI credential path is wired end to end, with no env of its own: the staging presenter, the delegated editor
 * switch (off, every hook is a no-op, so nothing runs ahead of a send it refuses), the staging Worker (as
 * `admitProfileEditor` pins it) and its secret, and the Supabase keys the sign-in bridge already uses. Plain reads.
 */
function aiCredentialConfigured(): boolean {
    const { EZIL_UNIVERSE_PROFILE_TOOLS, EZIL_DELEGATION_AUDIENCE } = process.env;
    return presenterEnabled({ EZIL_UNIVERSE_PROFILE_TOOLS, EZIL_DELEGATION_AUDIENCE })
        && editorDelegationEnabled(process.env)
        && process.env.CLOUDFLARE_GUACAMOLE_WORKER_URL?.replace(/\/$/, '') === BROWSER_STAGING_WORKER
        && !!process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim()
        && !!process.env.NEXT_PUBLIC_SUPABASE_URL && !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY && !!process.env.SUPABASE_SERVICE_ROLE_KEY
        && resolveCloudflareGuacamoleConfig().isConfigured;
}

/** One per process: its token cache and throttles span requests (./ai-credential.ts). */
const credentials = createProfileAiCredential({
    configured: aiCredentialConfigured,
    enrollmentConfigured: aiEnrollmentConfigured,
    readAccount: (userId) => readLinkedAiAccount(db, userId),
    enroll: (userId, sub) => enrollAiMember(userId, sub),
    enqueueFree: async (userId) => enqueueFreeAiCreditsFor(getBillingDeps(), userId),
    mint: (account) => mintLinkedAccessToken(account),
    push: (userId, sandboxName, token) => pushOwnedAiCredential({
        config: resolveCloudflareGuacamoleConfig(), hmacSecret: process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '', sandboxName, token,
        includedModels: () => aiIncludedModelsFor(userId), creditsPending: () => aiCreditsPendingFor(userId),
    }),
    defer: (work) => {
        try { after(work); } catch { /* no request context: the work runs on its own */ }
    },
    now: () => Date.now(),
    log: (line) => console.info(line),
});

async function receiver(signal: AbortSignal, path: string, body: unknown, expected: string, principal: { userId: string; clientId: string },
    handle: (request: Request, verify: (headers: Headers, input: string, procedure: string) => Promise<typeof principal | null>) => Promise<Response>,
): Promise<ReceiverReply> {
    const request = new Request(BROWSER_STAGING_OS + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    // The presenter was verified by this route; the receiver's own procedure must be exactly the one this op names.
    const response = await handle(request, async (_headers, _input, procedure) => (procedure === expected ? principal : null));
    return { status: response.status, body: await response.json().catch(() => null) };
}

export async function POST(request: Request): Promise<Response> {
    const env = {
        EZIL_UNIVERSE_PROFILE_TOOLS: process.env.EZIL_UNIVERSE_PROFILE_TOOLS,
        EZIL_UNIVERSE_PRESENTER_JWKS: process.env.EZIL_UNIVERSE_PRESENTER_JWKS,
        EZIL_UNIVERSE_ID_TOKEN_AUDIENCE: process.env.EZIL_UNIVERSE_ID_TOKEN_AUDIENCE,
        EZIL_DELEGATION_AUDIENCE: process.env.EZIL_DELEGATION_AUDIENCE,
    };
    return handleProfileTools(request, {
        enabled: presenterEnabled(env),
        readBody: async (message) => new TextEncoder().encode(await readSmallBody(message, MAX_BODY_BYTES)),
        async verify(header, raw, op, idempotencyKey) {
            return verifyPresenter(header, raw, op, idempotencyKey, {
                config: await presenterConfig(env),
                now: () => Math.floor(Date.now() / 1000),
                verifySubjectToken: verifyRetainedIdTokenForAudience,
                consumeJti: (jti, expiresAt) => consumeDelegationJti(db, jti, expiresAt),
            });
        },
        async resolveAccount(subject, verifiedEmail) {
            const existing = await findDelegatedAccount(db, { issuer: 'auth0', subject });
            if (existing) return existing.id;
            if (!verifiedEmail) return null;
            await ensureMcpAuth0Account(db, createAdminClient({ timeoutMs: 5_000 }).auth.admin, { sub: subject, email: verifiedEmail })
                .catch(() => undefined);
            return (await findDelegatedAccount(db, { issuer: 'auth0', subject }))?.id ?? null;
        },
        operations(userId, jti, subject, emailVerified) {
            const principal = { userId, clientId: CLIENT_ID };
            // Only what the account row proves, as the delegation context builds it: no email, no role.
            const user: User = { id: userId, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' };
            // After the response where Next can hold the request open; otherwise (no request context) right away.
            const later = (run: () => Promise<unknown>) => {
                try { after(run); } catch { void run(); }
            };
            const renewLater = (trigger: ProfileAiTrigger, computerId: string, opts?: { ready?: boolean }) => {
                if (!aiCredentialConfigured()) return;
                later(() => credentials.renew({ userId, subject, computerId }, trigger, opts));
            };
            /** The owner-scoped session row names the computer; another person's session is null (the op's own not_found). */
            const sessionComputer = async (sessionId: string) => (await getSession(db, userId, sessionId).catch(() => null))?.computerId ?? null;
            // The browser bridge signs in only an EZiL ID whose email is verified; without that, no hook exists.
            const aiCredential: ProfileAiCredentialHooks | undefined = !emailVerified ? undefined : {
                afterEditorStart: (computerId) => renewLater('editor_start', computerId),
                afterEditorStatus: (computerId, ready) => renewLater('editor_status', computerId, { ready }),
                afterChatOpen: (computerId) => renewLater('chat_open', computerId),
                async beforeSend(sessionId) {
                    if (!aiCredentialConfigured()) return;
                    const computerId = await sessionComputer(sessionId);
                    if (!computerId) return;
                    const renewal = credentials.renew({ userId, subject, computerId }, 'chat_send');
                    try { after(renewal); } catch { /* no request context: the race below still bounds the wait */ }
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    await Promise.race([renewal, new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, PROFILE_AI_CREDENTIAL_SEND_BUDGET_MS);
                        timer.unref?.();
                    })]);
                    clearTimeout(timer);
                },
                afterChatResult(sessionId) {
                    // Throttled per session before the session read; a token already accepted for that computer is not pushed again.
                    if (!aiCredentialConfigured() || !credentials.resultDue(sessionId)) return;
                    later(async () => {
                        const computerId = await sessionComputer(sessionId);
                        if (computerId) await credentials.renew({ userId, subject, computerId }, 'chat_result');
                    });
                },
            };
            return {
                osOrigin: BROWSER_STAGING_OS,
                ...(aiCredential ? { aiCredential } : {}),
                async call(procedure, type, input, options) {
                    const ctx: TRPCContext = {
                        db, user, headers: new Headers(),
                        ...(procedure === 'computer.start' && type === 'mutation' ? {
                            prepareProfileEditor: (computerId, provider, editor) => admitProfileEditor(db, userId, computerId, provider, editor),
                            // The signed op input's explicit request; the procedure's own wire input cannot carry it.
                            ...(options?.forEditor === true ? { profileForEditor: true as const } : {}),
                        } : {}),
                        delegation: { status: 'accepted', type, call: { jti, clientId: CLIENT_ID, userId, procedure } },
                    };
                    const [scope, name] = procedure.split('.') as [string, string];
                    const caller = createCaller(ctx) as unknown as Record<string, Record<string, (input?: unknown) => Promise<unknown>>>;
                    return caller[scope]![name]!(input);
                },
                browserOpen: (computerId, input) => receiver(request.signal, `/api/mcp/browser-sessions/${computerId}/open-url`, input,
                    BROWSER_OPEN_PROCEDURE, principal, stagingBrowserOpen),
                browserProfileOpen: (computerId, input) => receiver(request.signal, `/api/mcp/browser-sessions/${computerId}/observe`, input,
                    PROFILE_BROWSER_PROCEDURE, principal, stagingProfileBrowserOpen),
                browserObserve: (computerId, input) => receiver(request.signal, `/api/mcp/browser-sessions/${computerId}/observe`, input,
                    BROWSER_OBSERVE_PROCEDURE, principal, stagingBrowserObserve),
            };
        },
    });
}
