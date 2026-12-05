/**
 * The seven `/api/shell/files/*` Route Handlers' shared body (issue #455).
 *
 * Each route is two lines — `export const POST = filesRoute('list')` and its
 * `maxDuration` — because the transport is identical and only the operation
 * differs. Every one of them:
 *
 *   1. authenticates with `createTRPCContext` (a 401 for an anonymous caller,
 *      before the body is read), exactly like the other `/api/shell/*` routes;
 *   2. caps the body BEFORE `JSON.parse` — one base64 chunk plus its keys;
 *   3. calls the files procedure on its own unmounted router, the ONE place
 *      that resolves the caller's computer and forwards to the signed Worker
 *      route; it is not on `appRouter` precisely so this is the only way in;
 *   4. returns the Worker's own `{ok, ...}` / `{ok:false, error}` with its
 *      status, so the shell can show `files_outside_root` rather than a
 *      generic message.
 *
 * 🔴 Nothing here takes a computer id, a sandbox name or a path prefix from the
 * browser: the procedure resolves the computer from the caller, and the Worker
 * resolves both roots from its own configuration.
 */

import { filesRouter } from '@/server/api/routers/files';
import { createTRPCContext } from '@/server/api/trpc';
import { FILES_MAX_BODY_BYTES, type FilesOp } from '@/server/lib/compute/files';
import { traced } from '@/server/lib/trace-context';
import { readFilesBody } from './files-body';
import { shellErrorResponse, shellJson, shellUnauthenticated } from './http';

/**
 * Both the read and the mutation budgets of the Worker, plus its transport
 * margin. The Worker's own caps are 20 s and 60 s; this is the outer budget for
 * the coldest case (a chunked upload of a large file is many requests, each
 * short, so one request never approaches it).
 */
export const FILES_ROUTE_MAX_DURATION_S = 120;

async function handle(request: Request, op: FilesOp): Promise<Response> {
    try {
        const headers = new Headers(request.headers);
        // `/api/trpc` tags its own callers; this one tags itself honestly.
        headers.set('x-trpc-source', 'shell-http');
        const ctx = await createTRPCContext({ headers });
        if (!ctx.user) return shellUnauthenticated();

        const body = await readFilesBody(request);
        if (body instanceof Response) return body;

        const caller = filesRouter.createCaller(ctx);
        const result = await caller.files({ op, body });
        return shellJson(result.answer, result.status);
    } catch (error) {
        return shellErrorResponse(error, `POST /api/shell/files/${op}`);
    }
}

/** One Route Handler for `op`, traced like the other shell routes. */
export function filesRoute(op: FilesOp): (request: Request) => Promise<Response> {
    return traced((request: Request) => handle(request, op));
}
