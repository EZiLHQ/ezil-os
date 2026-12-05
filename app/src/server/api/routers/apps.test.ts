import { initTRPC, TRPCError } from '@trpc/server';
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../trpc', () => {
    const t = initTRPC.context<{ user?: { id: string } }>().create();
    return {
        createTRPCRouter: t.router,
        protectedProcedure: t.procedure.use(({ ctx, next }) => {
            if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' });
            return next();
        }),
    };
});
vi.mock('@/server/lib/compute/aws-control-auth', () => ({ controlTargetFor: vi.fn() }));
import { controlTargetFor } from '@/server/lib/compute/aws-control-auth';
import { appsRouter } from './apps';

const computerId = '22222222-2222-4222-8222-222222222222';
const userId = '11111111-1111-4111-8111-111111111111';

describe('store access', () => {
    it('scopes every computer operation before a publisher, install record, or provider can be reached', async () => {
        const findFirst = vi.fn(async () => undefined);
        const db = { query: { computers: { findFirst } } };
        const api = appsRouter.createCaller({ db, user: { id: userId } } as never);
        for (const run of [
            () => api.install({ computerId, appIdOrManifestUrl: 'https://publisher.example/ezil-app.json' }),
            () => api.status({ computerId }),
            () => api.persistenceWarning({ computerId }),
            () => api.open({ computerId, appId: 'sketch' }),
            () => api.uninstall({ computerId, appId: 'sketch' }),
        ]) await expect(run()).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(findFirst).toHaveBeenCalledTimes(5);
        for (const [args] of findFirst.mock.calls as unknown as [{ where: Parameters<PgDialect['sqlToQuery']>[0] }][]) {
            const query = new PgDialect().sqlToQuery(args.where);
            expect(query.params).toEqual([computerId, userId]);
            expect(query.sql).toContain('"ezil_computers"."deleted_at" is null');
        }
        expect(controlTargetFor).not.toHaveBeenCalled();
    });

    it('refuses a client command even when the computer exists', async () => {
        const db = { query: { computers: { findFirst: async () => ({ id: computerId }) } } };
        const api = appsRouter.createCaller({ db, user: { id: userId } } as never);
        await expect(api.install({ computerId, appIdOrManifestUrl: 'xournalpp', command: 'arbitrary' } as never))
            .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
});
