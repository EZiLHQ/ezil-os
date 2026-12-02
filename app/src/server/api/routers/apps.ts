import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { appCatalog } from '../../../../../sdk/src/catalog';
import { installFromSource, installedApps, openApp, uninstallApp } from '@/server/apps/installations';
import { requestAppAction } from '@/server/apps/worker';
import { controlTargetFor } from '@/server/lib/compute/aws-control-auth';
import { PlacementOwnerError, placementOwnerTrpcError } from '@/server/lib/compute/placement';
import { createTRPCRouter, protectedProcedure } from '../trpc';
import { liveOwnedComputer } from './computer-store';

const computer = z.object({ computerId: z.string().uuid() });
const app = computer.extend({ appId: z.string().min(1).max(128) }).strict();
const owner = protectedProcedure.input(computer).use(async ({ ctx, input, next }) => {
    const ref = { userId: ctx.user.id, computerId: input.computerId };
    const row = await ctx.db.query.computers.findFirst({
        where: liveOwnedComputer(ref.userId, ref.computerId), columns: { id: true },
    });
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
    try {
        const target = await controlTargetFor(ctx.db, ref);
        return next({ ctx: { installScope: { db: ctx.db, computer: ref, target } } });
    } catch (err) {
        if (err instanceof PlacementOwnerError) throw placementOwnerTrpcError(err);
        throw err;
    }
});

export const appsRouter = createTRPCRouter({
    catalog: protectedProcedure.query(() => appCatalog),
    status: owner.input(computer.strict()).query(({ ctx }) => installedApps(ctx.installScope)),
    persistenceWarning: owner.input(computer.strict()).query(async ({ ctx }) => {
        const { target, computer: ref } = ctx.installScope;
        if (target.auth.kind === 'v2' && target.auth.claims.provider === 'aws-ec2') return { tooLarge: false };
        const status = await requestAppAction(target, ref, { action: 'status', body: {} });
        return { tooLarge: status.tooLarge };
    }),
    install: owner.input(computer.extend({ appIdOrManifestUrl: z.string().min(1).max(2048) }).strict())
        .mutation(({ ctx, input }) => installFromSource(ctx.installScope, input.appIdOrManifestUrl)),
    open: owner.input(app).mutation(({ ctx, input }) => openApp(ctx.installScope, input.appId)),
    uninstall: owner.input(app).mutation(({ ctx, input }) => uninstallApp(ctx.installScope, input.appId)),
});
