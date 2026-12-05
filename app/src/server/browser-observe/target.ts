import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/server/db';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { ENROLLMENT_FAILED, ENROLLMENT_PENDING, POOL_SESSION_PENDING, PlacementOwnerError, readPlacement } from '@/server/lib/compute/placement';
import { PROFILE_BROWSER_ORIGIN } from './contract';

type Principal = { userId: string; clientId: string };
type Purpose = 'ezil-browser-observe-v1' | 'ezil-browser-open-url-v1' | 'ezil-shell-browser-tools-v1';
type SignedLogin = { issuer: string; subject: string; sessionId: string };
export interface BrowserTarget {
    sandboxId: string;
    binding: string;
    aws?: { generation: number; leaseEpoch: number };
}

export function resolveCloudflareBrowserTarget(principal: Principal, computerId: string, purpose: Purpose) {
    return resolveTarget(principal, computerId, purpose, false);
}

/** Only the verified Universe presenter has a route to the AWS browser. */
export function resolveProfileBrowserTarget(principal: Principal, computerId: string) {
    if (principal.clientId !== PROFILE_BROWSER_ORIGIN) return Promise.resolve(null);
    return resolveTarget(principal, computerId, 'ezil-browser-observe-v1', true);
}

/**
 * The EZiL Browser app's tools: the owner's active AWS placement only, never Cloudflare and never another computer.
 * The binding's principal is the signed EZiL ID login (issuer, subject and login session), so a sign-out, another
 * login, another owner, another computer or any placement change makes earlier sessions unreachable.
 */
export function resolveShellBrowserToolsTarget(userId: string, computerId: string, login: SignedLogin) {
    return resolveTarget({ userId, clientId: JSON.stringify([login.issuer, login.subject, login.sessionId]) },
        computerId, 'ezil-shell-browser-tools-v1', true, true);
}

async function resolveTarget({ userId, clientId }: Principal, computerId: string, purpose: Purpose,
    profile: boolean, awsOnly = false): Promise<BrowserTarget | null> {
    try {
        const owned = await db.execute<{ owned: number }>(sql`/* browser:owned-now */
            SELECT 1 AS owned FROM public.ezil_computers
            WHERE id = ${computerId}::uuid AND user_id = ${userId}::uuid AND deleted_at IS NULL
            LIMIT 2`);
        if (owned.length !== 1 || owned[0]?.owned !== 1) return null;

        const { record } = await readPlacement(db, computerId, userId);
        if (!record) return null;
        if (record.provider === 'aws-ec2') {
            if (!profile || record.store !== 'ebs' || record.state !== 'RUNNING' || record.generation < 1 || record.leaseEpoch < 1
                || !record.leaseUntil || record.leaseUntil.getTime() <= Date.now()
                || !record.instanceId || !/^i-[0-9a-f]{8,17}$/.test(record.instanceId)
                || !record.volumeId || !/^vol-[0-9a-f]{8,17}$/.test(record.volumeId) || !record.fenceToken
                || record.enrollNonceHash || record.lifecycleJobId || record.lifecycleDigest
                || [ENROLLMENT_FAILED, ENROLLMENT_PENDING, POOL_SESSION_PENDING].includes(record.lastError ?? '')) return null;
            const sandboxId = deriveGuacamoleSandboxId(record.ownerUserId, record.computerId.toLowerCase());
            // Lease renewal updates updatedAt on the same host. Invalidate retained handles on a different
            // instance, disk, tunnel or writer fence, and re-evaluate live ownership and expiry on every read.
            const binding = createHash('sha256').update(JSON.stringify([
                purpose, record.ownerUserId, clientId, record.computerId, sandboxId, record.provider, record.store,
                record.generation, record.leaseEpoch, record.fenceToken, record.instanceId, record.volumeId, record.tunnelId,
            ])).digest('hex');
            return { sandboxId, binding, aws: { generation: record.generation, leaseEpoch: record.leaseEpoch } };
        }
        if (awsOnly) return null;
        // Cloudflare uses the Worker container and migration fence to establish live readiness.
        // Cloudflare rows are written at generation 1 / epoch 0 (`pinCloudflarePlacement`); legacy rows are 0/0.
        // Any other generation or a leased epoch means a move or an AWS-style lease.
        if (record.provider !== 'cloudflare' || record.leaseEpoch !== 0 || (record.generation !== 0 && record.generation !== 1)
            || (record.state !== 'STOPPED' && record.state !== 'RUNNING')) return null;

        const sandboxId = deriveGuacamoleSandboxId(userId, computerId);
        const binding = createHash('sha256').update(JSON.stringify([
            purpose, userId, clientId, computerId, sandboxId, record.updatedAt.toISOString(),
        ])).digest('hex');
        return { sandboxId, binding };
    } catch (error) {
        if (error instanceof PlacementOwnerError) return null;
        throw error;
    }
}
