import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import { retainedIdentity } from '@/server/auth/retained-identity';
import { browserTestOrigins } from '@/server/browser-open/contract';
import { resolveShellBrowserToolsTarget } from '@/server/browser-observe/target';
import { BROWSER_TOOLS_CONTRACT_VERSION, browserToolCall, browserTools } from '@/server/browser-tools/contract';
import { shellBrowserToolsComputers, shellBrowserToolsEnabled } from '@/server/browser-tools/gate';
import { browserToolFailure, relayShellBrowserTool, shellBrowserToolCall } from '@/server/browser-tools/staging';
import { shellErrorResponse, shellJson, shellUnauthenticated } from '@/server/shell/http';

// Two identity reads, two placement reads and one relayed call (the Worker's own deadline is 8 s).
export const maxDuration = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const refuse = (code: string, message: string, status: number) => shellJson({ error: { code, message } }, status);
const refreshIdentity = () => refuse('IDENTITY_REFRESH_REQUIRED', 'Sign in again to use Browser tools on this computer.', 409);
const unavailable = () => refuse('browser_tools_unavailable', 'Browser tools are not available on this computer right now.', 409);

type ToolsRequest = { computerId: string; method: 'tools/list' }
    | { computerId: string; method: 'tools/call'; requestId: string; name: string; arguments: unknown };

/** Exactly `{computerId, method: "tools/list"}` or `{computerId, method: "tools/call", requestId, name, arguments}`. */
function toolsRequest(body: unknown): ToolsRequest | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const value = body as Record<string, unknown>;
    if (typeof value.computerId !== 'string' || !UUID.test(value.computerId)) return null;
    const keys = Object.keys(value).sort().join(',');
    if (value.method === 'tools/list' && keys === 'computerId,method') return { computerId: value.computerId, method: 'tools/list' };
    if (value.method !== 'tools/call' || keys !== 'arguments,computerId,method,name,requestId'
        || typeof value.requestId !== 'string' || !UUID.test(value.requestId) || typeof value.name !== 'string') return null;
    return { computerId: value.computerId, method: 'tools/call', requestId: value.requestId, name: value.name, arguments: value.arguments };
}

/**
 * The EZiL Browser app's tools: the shared `ezil-browser-tools/1` list and calls, on the signed-in owner's running AWS
 * computer, through the same session service Code's `ezil-browser` built-in uses.
 *
 * The caller supplies no principal and no binding. Every call checks, in order: the OS session, the computer's owner,
 * the eligible-computer list, the signed EZiL ID login and the live AWS placement, and derives the binding from them.
 * After the call the login and the placement are read again, and nothing (a recorded result included) is returned
 * unless both are unchanged. There is no Cloudflare path and no fallback browser.
 */
export async function POST(req: Request) {
    try {
        const headers = new Headers(req.headers);
        headers.set('x-trpc-source', 'shell-http');
        const ctx = await createTRPCContext({ headers });
        if (!ctx.user) return shellUnauthenticated();
        let body: unknown;
        try { body = await req.json(); } catch { return refuse('BAD_REQUEST', 'Expected a JSON body.', 400); }
        const request = toolsRequest(body);
        if (!request) return refuse('BAD_REQUEST', 'Expected a computer and one Browser tools request.', 400);
        if (!shellBrowserToolsEnabled()) return refuse('browser_tools_not_enabled', 'Browser tools are not enabled.', 404);
        const caller = appRouter.createCaller(ctx, { signal: req.signal });
        await caller.computer.get({ id: request.computerId });
        if (!shellBrowserToolsComputers().has(request.computerId)) return unavailable();
        const userId = ctx.user.id;
        const login = await retainedIdentity(userId).catch(() => null);
        if (!login) return refreshIdentity();
        const target = await resolveShellBrowserToolsTarget(userId, request.computerId, login);
        if (!target) return unavailable();
        if (request.method === 'tools/list') return shellJson({ contract: BROWSER_TOOLS_CONTRACT_VERSION, tools: browserTools });

        const parsed = browserToolCall(request.name, request.arguments);
        if (!parsed) return refuse('BAD_REQUEST', 'Invalid Browser tool arguments.', 400);
        const call = shellBrowserToolCall(parsed);
        if (call.origin && !browserTestOrigins(process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS).has(call.origin)) {
            return shellJson({ result: browserToolFailure(request.requestId, 'destination_denied', 'destination') });
        }
        const result = await relayShellBrowserTool(target, { userId, computerId: request.computerId }, request.requestId, call, req.signal);
        const current = await retainedIdentity(userId).catch(() => null);
        if (!current || current.sessionId !== login.sessionId || current.subject !== login.subject
            || current.issuer !== login.issuer) return refreshIdentity();
        const after = await resolveShellBrowserToolsTarget(userId, request.computerId, current);
        if (after?.binding !== target.binding) {
            return shellJson({ result: browserToolFailure(request.requestId, 'browser_session_stale', 'placement') });
        }
        return shellJson({ result });
    } catch (error) { return shellErrorResponse(error, 'POST /api/shell/browser-tools'); }
}
