import { TRPCError } from '@trpc/server';

import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import { resolveCloudflareGuacamoleConfig } from '@/server/lib/cloudflare-guacamole-provider';
import { controlTargetFor } from '@/server/lib/compute/aws-control-auth';
import { claudePanelModels, requestClaudePanelIntent, type ClaudePanelCode } from '@/server/lib/compute/claude-panel-intent';
import { PlacementOwnerError, type PlacementExecutor } from '@/server/lib/compute/placement';
import { shellErrorResponse, shellJson, shellUnauthenticated } from '@/server/shell/http';

/**
 * `/api/shell/claude-panel-intent` — "Open Claude Code with EZiL" in the Code window (shell/ezil/apps/code-claude-panel.js).
 *
 *   POST { computerId } -> { ok: true, operationId, notAfter } | { error: { code: 'claude_panel_<reason>', message } }
 *
 * One click is one owner-attested operation: the session user, a computer they own (the router's `computer.get`, then
 * the placement owner in `controlTargetFor`), an AWS computer only, and the configured panel models. Everything else is
 * refused BEFORE any Worker call. The Worker signs the host's intent; see `requestClaudePanelIntent` for what this
 * route can and cannot choose. The answer never carries the intent's MAC or any credential. Same feature-detection
 * contract as `restart`: the shell draws the action only while `SHELL_API_ROUTES.claudePanelIntent` is published,
 * which `toShellDesktopState` does only while the panel models are configured.
 */
export const maxDuration = 30;

const MESSAGES: Record<ClaudePanelCode, [number, string]> = {
    unsupported: [409, 'Claude Code with EZiL is not available on this computer.'],
    not_enabled: [409, 'Claude Code with EZiL is not turned on yet.'],
    model_not_offered: [409, 'Claude Code with EZiL could not start: its models are not offered right now.'],
    computer_changed: [409, 'Your computer changed while Claude Code with EZiL was starting. Try again.'],
    unavailable: [503, 'Claude Code with EZiL could not start. Make sure your computer is running, then try again.'],
};
const refuse = (code: string, message: string, status: number) => shellJson({ error: { code, message } }, status);

export async function POST(req: Request) {
    try {
        // Authenticate BEFORE parsing the body: an unauthenticated caller learns exactly one thing.
        const headers = new Headers(req.headers);
        headers.set('x-trpc-source', 'shell-http');
        const ctx = await createTRPCContext({ headers });
        if (!ctx.user) return shellUnauthenticated();
        let body: unknown;
        try { body = await req.json(); } catch { return refuse('BAD_REQUEST', 'Expected a JSON body.', 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join(',') !== 'computerId') {
            return refuse('BAD_REQUEST', 'Expected a computer.', 400);
        }
        const { computerId } = body as { computerId: unknown };
        if (typeof computerId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(computerId)) {
            return refuse('BAD_REQUEST', 'Expected a computer.', 400);
        }
        const caller = appRouter.createCaller(ctx, { signal: req.signal });
        await caller.computer.get({ id: computerId });
        let target;
        try { target = await controlTargetFor(ctx.db as unknown as PlacementExecutor, { userId: ctx.user.id, computerId }); }
        catch (error) {
            if (error instanceof PlacementOwnerError) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
            throw error;
        }
        const result = await requestClaudePanelIntent(resolveCloudflareGuacamoleConfig().workerUrl,
            process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '', target, claudePanelModels(process.env),
            { signal: req.signal });
        if (result.ok) return shellJson({ ok: true, operationId: result.operationId, notAfter: result.notAfter });
        const [status, message] = MESSAGES[result.code];
        return refuse(`claude_panel_${result.code}`, message, status);
    } catch (error) { return shellErrorResponse(error, 'POST /api/shell/claude-panel-intent'); }
}
