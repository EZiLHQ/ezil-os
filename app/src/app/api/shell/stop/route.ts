import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import { shellErrorResponse, shellJson, shellUnauthenticated } from '@/server/shell/http';
import { traced } from '@/server/lib/trace-context';
export const maxDuration = 300;
/** Final checkpoint + teardown, preserving the computer row and durable workspace. */
async function handlePOST(req: Request) {
    try {
        const headers = new Headers(req.headers); headers.set('x-trpc-source', 'shell-http');
        const ctx = await createTRPCContext({ headers }); if (!ctx.user) return shellUnauthenticated();
        let body: { computerId?: string }; try { body = await req.json(); } catch { return shellJson({ ok:false,error:'invalid_json_body' },400); }
        return shellJson(await appRouter.createCaller(ctx).cloudflareGuacamole.terminate({ computerId:body?.computerId ?? '', confirm:true }));
    } catch (error) { return shellErrorResponse(error, 'POST /api/shell/stop'); }
}

// TRACE-PLAN Phase 0: this request's `x-ezil-trace` (UUIDv4 only) for its log lines and its Worker calls.
export const POST = traced(handlePOST);
