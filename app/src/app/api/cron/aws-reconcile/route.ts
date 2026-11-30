import { env } from '@/env';
import { defaultAwsCollaborators } from '@/server/api/routers/compute-dispatch';
import { db } from '@/server/db';
import type { SessionDb } from '@/server/agent-session/store';
import { isAwsComputersEnabled, readAwsEnrollUrl } from '@/server/lib/compute/aws-config';
import { createPoolDeps } from '@/server/lib/compute/aws-pool-runtime';
import { runAwsBackgroundReconcile } from '@/server/lib/compute/aws-receipts';
import type { PlacementDb } from '@/server/lib/compute/placement';

/**
 * `GET /api/cron/aws-reconcile`: the EXISTING full AWS background reconcile
 * (`runAwsBackgroundReconcile`: deleted computers, then `reconcileAwsFleet`, which notices
 * guest idle stops and lapsed leases), on the staging minute timer. Before this, only the
 * daily sandbox-reap and interactive calls ran it, so an idle-stopped computer stayed
 * RUNNING/leased in placement and pool accounting until the next full pass
 * (team/ROOT-IDLE-DOWNSCALE-REVIEW-118.md). AWS fleet reconciliation keeps its existing per-pass bounds (FLEET_RECONCILE_LIMIT / RETIRE_RECONCILE_LIMIT, with
 * SKIP LOCKED claims) and its own AWS kill switch. aws-stop-settle is unchanged.
 * Root ROOT-IDLE-POLICY-118 option (b) holds for every fleet caller: `reconcileAwsFleet` never stops a running guest
 * solely for a lapsed technical lease (caps and guest-stop settlement still run; ROOT-FLEET-LEASE-INCIDENT-118).
 */
export const maxDuration = 50;

export async function GET(req: Request): Promise<Response> {
    if (!env.CRON_SECRET || req.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
        return new Response(null, { status: 404 });
    }
    // AWS off: answer like runAwsBackgroundReconcile does, without building any collaborator.
    if (!isAwsComputersEnabled(process.env)) {
        return Response.json({ ok: true, skipped: 'aws_disabled' }, { headers: { 'cache-control': 'no-store' } });
    }
    const placementDb = db as unknown as PlacementDb;
    const [result] = await Promise.all([
        runAwsBackgroundReconcile(process.env, {
            db: placementDb, ...defaultAwsCollaborators(process.env), pool: createPoolDeps(placementDb, process.env),
            // Inside the 50 s timer budget; unclaimed rows rotate to the next minute's pass.
            signal: AbortSignal.timeout(40_000),
        }),
        verifyStagingUpdates(placementDb),
    ]);
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
}

async function verifyStagingUpdates(db: PlacementDb) {
    if (readAwsEnrollUrl(process.env) !== 'https://os-staging.ezil.work/api/compute/aws/enroll') return;
    try {
        const { verifyLaunchedStagingImageUpdates } = await import('@/server/lib/compute/aws-auto-update');
        const { reconcileProfileImageStarts } = await import('@/server/computer-start/profile-image-start');
        await verifyLaunchedStagingImageUpdates(db);
        await reconcileProfileImageStarts(db as unknown as SessionDb);
    } catch {
        console.warn('[aws-auto-update] background verification unavailable');
    }
}
