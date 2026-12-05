/**
 * The Files app's ONE server seam (issue #455).
 *
 * 🔴 Deliberately NOT a member of `appRouter`. Every mounted router is a public
 * `/api/trpc/<router>.<procedure>` endpoint, and tRPC has to read and parse a
 * request body BEFORE any procedure runs — so `cloudflareGuacamole.files` was
 * reachable as `/api/trpc/cloudflareGuacamole.files` with a body of any size,
 * while the shell's own `/api/shell/files/<op>` routes cap it before
 * `JSON.parse` (`server/shell/files-body.ts`). Guarding that path would not have
 * been enough: a batched tRPC request carries several procedures in one body, so
 * "is this the files one" is not a question the transport can answer, and a
 * global body cap would change every other procedure's contract. Unmounted, the
 * seven Route Handlers are the only callers, through
 * `filesRouter.createCaller(ctx)` in `server/shell/files-route.ts`.
 *
 * 🔴 The computer is resolved FROM THE CALLER, not from the request:
 * `pickDefaultComputer` over the caller's live rows (`liveComputersOf`).
 * There is no `computerId` in the input at all, so there is nothing for a
 * page — or a compromised one — to substitute, and the Worker's sandbox
 * name is derived from that row (`controlTarget`, which is also where an
 * AWS placement takes its v2 claims).
 *
 * The answer is the Worker's own `{ok, ...}` / `{ok:false, error}` with the
 * status it should be returned under; a refusal is not a tRPC error, because
 * the shell needs the named code (`files_outside_root`, `files_too_large`,
 * `files_unsupported_provider`, …) to show, not a message. Only "you have no
 * computer" is a tRPC NOT_FOUND, like every other per-computer procedure.
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { resolveCloudflareGuacamoleConfig } from '@/server/lib/cloudflare-guacamole-provider';
import { controlTarget } from '@/server/lib/compute/control-target';
import { FILES_OPS, requestFiles } from '@/server/lib/compute/files';
import { liveComputersOf, pickDefaultComputer } from './computer-store';
import { createTRPCRouter, protectedProcedure } from '../trpc';

export const filesRouter = createTRPCRouter({
    /**
     * Every `/api/shell/files/<op>` route calls this with the page's own small
     * body — the cap has already been enforced on the bytes by then.
     */
    files: protectedProcedure
        .input(z.object({
            op: z.enum(FILES_OPS),
            body: z.record(z.unknown()),
            /**
             * Server-only: the deadline the CALLING route must answer by, from
             * its own entry. Not a browser field — this router is unmounted, so
             * the seven shell routes are the only callers.
             */
            deadlineAt: z.number().int().finite().optional(),
        }))
        .mutation(async ({ ctx, input, signal }) => {
            const rows = await ctx.db.query.computers.findMany({
                where: liveComputersOf(ctx.user.id),
                orderBy: (row, { asc }) => [asc(row.slot)],
            });
            const row = pickDefaultComputer(rows);
            if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
            const computer = { userId: ctx.user.id, computerId: row.id };
            const target = await controlTarget(ctx.db, ctx.user.id, row.id);
            const config = resolveCloudflareGuacamoleConfig();
            return requestFiles(config.workerUrl, process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '',
                target, computer, input.op, input.body, { signal, deadlineAt: input.deadlineAt });
        }),
});
