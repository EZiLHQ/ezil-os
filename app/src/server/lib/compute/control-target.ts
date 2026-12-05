/**
 * The control target (sandbox name + Worker auth) for an owned computer's
 * screen, focus, relay or files call: v2 `aws-ec2` claims for an AWS placement,
 * so the Worker refuses rather than waking a Cloudflare sandbox when its tunnel
 * is gone; the legacy v1 path otherwise. A placement owned by someone else
 * looks absent (NOT_FOUND), as in `routeComputer`.
 *
 * Shared by the procedures that take a `computerId` and by the Files router,
 * which resolves the caller's default computer first: the ownership mapping has
 * to be the same one on both paths, or a re-keyed row could reach a foreign
 * placement's sandbox through one of them.
 */
import { TRPCError } from '@trpc/server';

import { controlTargetFor, type ControlTarget } from './aws-control-auth';
import { PlacementOwnerError, type PlacementExecutor } from './placement';

export async function controlTarget(
    db: typeof import('@/server/db').db,
    userId: string,
    computerId: string,
): Promise<ControlTarget> {
    try {
        return await controlTargetFor(db as unknown as PlacementExecutor, { userId, computerId });
    } catch (err) {
        if (err instanceof PlacementOwnerError) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
        throw err;
    }
}
