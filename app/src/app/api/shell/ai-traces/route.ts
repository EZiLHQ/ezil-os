import { after } from 'next/server';
import { createTRPCContext } from '@/server/api/trpc';
import { handleAiTracesPost } from '@/server/ai-traces/http-handler';
import { traced } from '@/server/lib/trace-context';
export const maxDuration = 10;
async function handlePOST(req: Request): Promise<Response> {
    return handleAiTracesPost(req, {
        getContext: async request => {
            const headers = new Headers(request.headers);
            headers.set('x-trpc-source', 'shell-http');
            const ctx = await createTRPCContext({ headers });
            return { user: ctx.user, db: ctx.db };
        },
        schedule: after,
    });
}

// TRACE-PLAN Phase 0: this request's `x-ezil-trace` (UUIDv4 only) for its log lines and its Worker calls.
export const POST = traced(handlePOST);
