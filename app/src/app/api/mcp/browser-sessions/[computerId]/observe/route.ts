import { db } from '@/server/db';
import { AUTH0_ISSUER } from '@/server/auth/issuer';
import { authenticateBrowserDelegation, authenticateBrowserPageDelegation, authenticateBrowserControlDelegation, delegationConfig } from '@/server/api/delegation-auth';
import { consumeDelegationJti, findDelegatedAccount } from '@/server/api/delegation-store';
import { BROWSER_CONTROL_PROCEDURE, BROWSER_PAGE_PROCEDURE } from '@/server/browser-observe/contract';
import { stagingBrowserObserve } from '@/server/browser-observe/staging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
    return stagingBrowserObserve(request, async (headers, serializedInput, procedure) => {
        const config = await delegationConfig({
            EZIL_DELEGATION_ISSUER: process.env.EZIL_DELEGATION_ISSUER,
            EZIL_DELEGATION_AUDIENCE: process.env.EZIL_DELEGATION_AUDIENCE,
            EZIL_DELEGATION_PUBLIC_JWKS: process.env.EZIL_DELEGATION_PUBLIC_JWKS,
            EZIL_DELEGATION_CLIENT_IDS: process.env.EZIL_DELEGATION_CLIENT_IDS,
            NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
        }, AUTH0_ISSUER);
        const authenticate = procedure === BROWSER_CONTROL_PROCEDURE
            ? authenticateBrowserControlDelegation
            : procedure === BROWSER_PAGE_PROCEDURE ? authenticateBrowserPageDelegation : authenticateBrowserDelegation;
        const result = await authenticate(headers, {
            enabled: true, config, binding: { procedure, input: serializedInput },
            now: () => Math.floor(Date.now() / 1000),
            consumeJti: (jti, expiresAt) => consumeDelegationJti(db, jti, expiresAt),
            findAccount: identity => findDelegatedAccount(db, identity),
        });
        if (result.kind !== 'accepted') return null;
        const { userId, clientId } = result.call;
        return { userId, clientId };
    });
}
