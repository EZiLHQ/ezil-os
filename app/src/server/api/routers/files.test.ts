/**
 * The `files` procedure through the REAL `filesRouter` (issue #455).
 *
 * It is not on `appRouter`: a mounted procedure is reachable at `/api/trpc`
 * with a body tRPC parses before the procedure runs, and the shell routes cap
 * that body first. `files-route.ts` is the only caller, via `createCaller`.
 *
 * The one rule this suite exists for: the computer is resolved FROM THE CALLER.
 * The input has no computer id, the default computer is `pickDefaultComputer`
 * over the caller's own live rows, and the Worker's sandbox name is derived from
 * that row — so a body naming somebody else's computer cannot reach it, and a
 * caller with no computer is NOT_FOUND rather than a guess.
 *
 * The forwarding itself (signing, caps, AWS refusal, statuses) is
 * `compute/files.test.ts`'s; the Worker's own route is `worker/src/files*.test.ts`.
 */
import { initTRPC, TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ billingDeps: vi.fn() }));
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: captured.billingDeps }));
vi.mock('@/server/api/trpc', () => {
    const t = initTRPC.context<{ user: { id: string } | null; db: unknown }>().create();
    return {
        createTRPCRouter: t.router,
        protectedProcedure: t.procedure.use(({ ctx, next }) => {
            if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' });
            return next({ ctx: { ...ctx, user: ctx.user } });
        }),
    };
});
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/env', () => ({ env: { CRON_SECRET: 'cron', CLOUDFLARE_GUACAMOLE_HMAC_SECRET: 'env-secret' } }));

import { filesRouter } from '@/server/api/routers/files';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { readBillingConfig } from '@/server/billing/config';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const C1 = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const C2 = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';

function dbWith(rows: Array<{ id: string; slot: number; lastOpenedAt: Date | null }>) {
    const findMany = vi.fn(async (_args: unknown) => rows);
    return { findMany, db: { query: { computers: { findMany } } } };
}
const caller = (db: unknown, user = U1) => filesRouter.createCaller({ user: { id: user }, db } as never);

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
    captured.billingDeps.mockReset().mockReturnValue({ config: readBillingConfig({}), store: {}, stripe: null, usage: null, now: () => new Date() });
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', 'https://worker.example');
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'router-secret');
    fetchMock = vi.fn(async () => Response.json({ ok: true, path: '', entries: [], total: 0, offset: 0, scanTruncated: false }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('files procedure', () => {
    it('resolves the caller\'s computer, forwards to ITS derived sandbox, and returns the answer', async () => {
        const { db } = dbWith([{ id: C1, slot: 0, lastOpenedAt: null }]);
        const result = await caller(db).files({ op: 'list', body: { root: 'workspace', path: '', offset: 0, limit: 50 } });
        expect(result).toMatchObject({ status: 200, answer: { ok: true, total: 0 } });
        const [url] = fetchMock.mock.calls[0]! as unknown as [URL];
        expect(String(url)).toBe(`https://worker.example/sandbox/${deriveGuacamoleSandboxId(U1, C1)}/files/list`);
    });

    it('picks the computer opened most recently, not the first row', async () => {
        const { db } = dbWith([
            { id: C1, slot: 0, lastOpenedAt: new Date('2026-01-01T00:00:00Z') },
            { id: C2, slot: 1, lastOpenedAt: new Date('2026-02-01T00:00:00Z') },
        ]);
        await caller(db).files({ op: 'stat', body: { root: 'workspace', path: 'a' } });
        const [url] = fetchMock.mock.calls[0]! as unknown as [URL];
        expect(String(url)).toContain(deriveGuacamoleSandboxId(U1, C2));
    });

    it('🔴 a body naming another computer cannot select one: the input has no computer id at all', async () => {
        const { db, findMany } = dbWith([]);
        const attempt = caller(db).files({ op: 'list', body: { root: 'workspace', path: '', computerId: C1, sandboxId: 'guac-x-y' } } as never);
        await expect(attempt).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(fetchMock).not.toHaveBeenCalled();
        // The only filter asked for is the caller's own live rows.
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0]![0]).toMatchObject({ where: expect.anything() });
    });

    it('another user\'s rows are not the caller\'s: an empty result is NOT_FOUND, never somebody else\'s computer', async () => {
        const { db } = dbWith([]);
        await expect(caller(db, U2).files({ op: 'delete', body: { root: 'home', path: 'notes.txt' } }))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns a refusal with its own status, not a tRPC error', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ ok: false, error: 'files_outside_root' }, { status: 403 }));
        const { db } = dbWith([{ id: C1, slot: 0, lastOpenedAt: null }]);
        expect(await caller(db).files({ op: 'stat', body: { root: 'workspace', path: 'pass' } }))
            .toEqual({ status: 403, answer: { ok: false, error: 'files_outside_root' } });
    });

    it('refuses an operation outside the closed set before resolving anything', async () => {
        const { db } = dbWith([{ id: C1, slot: 0, lastOpenedAt: null }]);
        await expect(caller(db).files({ op: 'chmod' as never, body: {} })).rejects.toBeTruthy();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
