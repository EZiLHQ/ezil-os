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
import { FILES_MAX_BODY_BYTES, filesRouteDeadlineAt, type FilesOp } from '@/server/lib/compute/files';
import { traced } from '@/server/lib/trace-context';
import { readFilesBody } from './files-body';
import { shellErrorResponse, shellJson, shellUnauthenticated } from './http';



async function handle(request: Request, op: FilesOp): Promise<Response> {
    // Before anything else: the platform counts from here, not from the fetch.
    const startedAt = Date.now();
    try {
        const headers = new Headers(request.headers);
        // `/api/trpc` tags its own callers; this one tags itself honestly.
        headers.set('x-trpc-source', 'shell-http');
        const ctx = await createTRPCContext({ headers });
        if (!ctx.user) return shellUnauthenticated();

        const body = await readFilesBody(request);
        if (body instanceof Response) return body;

        // The caller's own abort signal rides along: a client that disconnects
        // must stop the Worker call instead of leaving it to its full budget.
        const caller = filesRouter.createCaller(ctx, { signal: request.signal });
        const result = await caller.files({ op, body, deadlineAt: filesRouteDeadlineAt(op, startedAt) });
        return shellJson(result.answer, result.status);
    } catch (error) {
        return shellErrorResponse(error, `POST /api/shell/files/${op}`);
    }
}

/** One Route Handler for `op`, traced like the other shell routes. */
export function filesRoute(op: FilesOp): (request: Request) => Promise<Response> {
    return traced((request: Request) => handle(request, op));
}
