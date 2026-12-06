import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import { isStageFirstPartyOpen } from '@/server/lib/compute/aws-stage-retained-boot';
import type { PlacementDb } from '@/server/lib/compute/placement';
import { shellErrorResponse, shellJson, shellUnauthenticated } from '@/server/shell/http';
import { isCrossOriginWrite } from '@/utils/request-origin';

/**
 * `/api/shell/computer-update` — Settings' computer update status and request for one of the caller's computers.
 *
 *   GET  ?computerId=<uuid>  — read only: never starts, joins or advances anything.
 *   POST { computerId }      — re-checks ownership and the same fail-closed preflight, fresh, before anything else.
 *                              STOPPED and eligible: start the guarded automatic image update; an update already in
 *                              flight for this computer: join it (never a second job). RUNNING: this POST is the
 *                              PRE-STOP AUTHORITY CHECK. It has no side effect at all, and answers `available` +
 *                              `restartRequired: true` only when the computer is fully eligible; the Settings UI
 *                              stops the computer only on that affirmative answer. Any other state: nothing changes.
 *   POST { computerId, join: true } — Settings' update watch: only advances this owner's automatic job already holding
 *                              the computer (never starts one); with no such job it answers exactly as the GET.
 *
 * 200 `{ ok: true, computerId, provider, state, restartRequired, reason, percent, stage }`
 * (`ComputerUpdateStatus`, `server/lib/compute/owner-image-update.ts`). Ownership is `computer.get` first (another
 * owner's computer is NOT_FOUND, before any placement or job read), then the placement's own owner check.
 * `maxDuration` matches the open routes: a request dispatches the same engine a Code open does.
 */
export const maxDuration = 300;

async function shellCaller(req: Request) {
    const headers = new Headers(req.headers);
    headers.set('x-trpc-source', 'shell-http');
    const ctx = await createTRPCContext({ headers });
    return { ctx, caller: appRouter.createCaller(ctx, { signal: req.signal }) };
}

type Shell = Awaited<ReturnType<typeof shellCaller>>;

/**
 * The owner's own first-party Settings ask, the only one a staging owner update permit (aws-owner-update-permit.ts)
 * lifts the operations pause for: no delegation and no Authorization header, a same-origin fetch, and a POST must also
 * come from the staging OS origin. Computed from the request itself; nothing in the body can set it.
 */
function firstPartySettings(req: Request, { ctx }: Shell): boolean {
    if (req.method.toUpperCase() === 'POST') return isStageFirstPartyOpen(req, 'open', !!ctx.delegation);
    return !ctx.delegation && req.headers.get('authorization') === null && req.headers.get('sec-fetch-site') === 'same-origin';
}

/** `computer.get` (NOT_FOUND for anyone else's computer, 400 for a malformed id) before any placement or job read. */
async function status({ ctx, caller }: Shell, userId: string, computerId: string, request: boolean | 'join', firstParty: boolean): Promise<Response> {
    await caller.computer.get({ id: computerId });
    const { ownerImageUpdate } = await import('@/server/lib/compute/owner-image-update');
    return shellJson(await ownerImageUpdate(ctx.db as unknown as PlacementDb, computerId, userId, request, firstParty));
}

export async function GET(req: Request) {
    try {
        const shell = await shellCaller(req);
        if (!shell.ctx.user) return shellUnauthenticated();
        return await status(shell, shell.ctx.user.id, new URL(req.url).searchParams.get('computerId') ?? '', false,
            firstPartySettings(req, shell));
    } catch (err) {
        return shellErrorResponse(err, 'GET /api/shell/computer-update');
    }
}

export async function POST(req: Request) {
    try {
        // A page served from someone's computer is same-site: refuse its write before anything is read.
        if (isCrossOriginWrite(req)) return shellJson({ error: { code: 'FORBIDDEN', message: 'Open this from EZiL OS.' } }, 403);
        const shell = await shellCaller(req);
        if (!shell.ctx.user) return shellUnauthenticated();
        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);
        }
        const { computerId, join } = (body ?? {}) as { computerId?: unknown; join?: unknown };
        return await status(shell, shell.ctx.user.id, typeof computerId === 'string' ? computerId : '', join === true ? 'join' : true,
            firstPartySettings(req, shell));
    } catch (err) {
        return shellErrorResponse(err, 'POST /api/shell/computer-update');
    }
}
