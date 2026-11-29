import { db } from '@/server/db';
import { AUTH0_ISSUER } from '@/server/auth/issuer';
import { authenticateBrowserOpenDelegation, delegationConfig } from '@/server/api/delegation-auth';
import { consumeDelegationJti, findDelegatedAccount } from '@/server/api/delegation-store';
import { stagingBrowserOpen } from '@/server/browser-open/staging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

export async function POST(request: Request): Promise<Response> {
    return stagingBrowserOpen(request, async (headers, serializedInput, procedure) => {
        const config = await delegationConfig({
            EZIL_DELEGATION_ISSUER: process.env.EZIL_DELEGATION_ISSUER,
            EZIL_DELEGATION_AUDIENCE: process.env.EZIL_DELEGATION_AUDIENCE,
            EZIL_DELEGATION_PUBLIC_JWKS: process.env.EZIL_DELEGATION_PUBLIC_JWKS,
            EZIL_DELEGATION_CLIENT_IDS: process.env.EZIL_DELEGATION_CLIENT_IDS,
            NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
        }, AUTH0_ISSUER);
        const result = await authenticateBrowserOpenDelegation(headers, {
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
