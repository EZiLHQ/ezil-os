import type { User } from '@supabase/supabase-js';

import { db } from '@/server/db';
import { createCaller } from '@/server/api/root';
import type { TRPCContext } from '@/server/api/trpc';
import { consumeDelegationJti, findDelegatedAccount } from '@/server/api/delegation-store';
import { enrollAiMember } from '@/server/auth/ai-enrollment';
import { verifyRetainedIdTokenForAudience } from '@/server/auth/auth0';
import { ensureMcpAuth0Account } from '@/server/auth/auth0-account';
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
import { handleProfileTools, MAX_BODY_BYTES } from '@/server/universe-profile/endpoint';
import { pushAiCredential } from '@/server/lib/ai-credential';
import { deriveGuacamoleSandboxId, resolveCloudflareGuacamoleConfig } from '@/server/lib/cloudflare-guacamole-provider';
import { admitProfileEditor } from '@/server/universe-profile/editor-admission';
import { editorCredential } from '@/server/universe-profile/editor-credential';
import { mintOwnerAccessToken } from '@/server/universe-profile/owner-session';
import type { ReceiverReply } from '@/server/universe-profile/operations';
import { PRESENTER_ISSUER, presenterConfig, presenterEnabled, verifyPresenter } from '@/server/universe-profile/presenter';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/** The OAuth-client slot of every control row and idempotency key this endpoint writes: Universe staging, never ''. */
const CLIENT_ID = PRESENTER_ISSUER;

/** The owner's own model credential for one of their computers (editor-credential.ts), on the staging Worker only. */
function ownerCredential(userId: string, subject: string) {
    return editorCredential(userId, subject, {
        enroll: (id, sub) => enrollAiMember(id, sub),
        freeCredits: id => enqueueFreeAiCreditsFor(getBillingDeps(), id),
        mint: (id, sub, signal) => mintOwnerAccessToken(createAdminClient({ timeoutMs: 4_000 }), id, sub, signal),
        includedModels: id => aiIncludedModelsFor(id),
        creditsPending: id => aiCreditsPendingFor(id),
        async push(computerId, accessToken, includedModels, creditsPending) {
            const config = resolveCloudflareGuacamoleConfig();
            if (config.workerUrl.replace(/\/$/, '') !== BROWSER_STAGING_WORKER) return { ok: false, skipped: 'not_configured' };
            return pushAiCredential(config, process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '',
                deriveGuacamoleSandboxId(userId, computerId.toLowerCase()), accessToken, fetch, includedModels, creditsPending);
        },
    });
}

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
        operations(userId, jti, subject) {
            const principal = { userId, clientId: CLIENT_ID };
            // Only what the account row proves, as the delegation context builds it: no email, no role.
            const user: User = { id: userId, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' };
            return {
                osOrigin: BROWSER_STAGING_OS,
                async call(procedure, type, input) {
                    const ctx: TRPCContext = {
                        db, user, headers: new Headers(),
                        ...(procedure === 'computer.start' && type === 'mutation' ? {
                            prepareProfileEditor: (computerId, provider, forEditor) => admitProfileEditor(db, userId, computerId, provider, forEditor),
                            // Used by a `forEditor` start only (computer-start/start.ts).
                            enrollEditorCredential: ownerCredential(userId, subject),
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
