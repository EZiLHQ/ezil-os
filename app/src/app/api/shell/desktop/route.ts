import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import type { PlacementDb } from '@/server/lib/compute/placement';
import { shellErrorResponse, shellJson, shellUnauthenticated } from '@/server/shell/http';
import { imageUpdateForOpenAnswer, imageUpdateForOpenError } from '@/server/shell/image-update-open';
import { isCrossOriginWrite } from '@/utils/request-origin';
import { isStageFirstPartyOpen } from '@/server/lib/compute/aws-stage-retained-boot';

/**
 * `/api/shell/desktop` — start a computer's desktop, and poll whether it is up.
 *
 * 🔴 `maxDuration` is NOT inherited from any platform default
 * (docs/PLATFORM-NOTES.md §13). A cold container boot is ~22-24s measured
 * (§11) and `requestGuacamolePreview` carries a 210s client budget
 * (`SANDBOX_COLD_START_TIMEOUT_MS` = 180s worker wait + 30s margin), so a
 * route left on the platform default is killed at 10-15s — long before the
 * desktop it is waiting for exists. The user would see a hard failure on
 * every single cold start, and a retry would fail identically. 300s is the
 * same value, for the same reason, as `src/app/api/trpc/[trpc]/route.ts`.
 *
 * Like `../session/route.ts` this is a TRANSPORT only. Ownership is checked
 * exactly once, inside `cloudflareGuacamole.previewUrl` / `.status`, which
 * derive the sandbox id from the AUTHENTICATED user id plus an
 * ownership-verified computer id. The Worker URL and HMAC secret never leave
 * the server; the browser receives only the opaque preview URL.
 *
 *   GET  ?computerId=... — cheap status poll. Does NOT wake a sleeping
 *                          container. Safe to call every 2s while a boot is
 *                          in flight, which is the one real mid-boot signal
 *                          the shell has (see `boot-phases`).
 *   GET  ?computerId=...&confirm=frame&frameUrl=...
 *                        — the POST-HANDOFF check. Asks the desktop origin
 *                          itself, over HTTP, whether it is serving. This is
 *                          the only signal that can tell a desktop from a 500
 *                          error page: the status poll above reads Durable
 *                          Object state and never crosses the edge, and the
 *                          iframe's `load` event fires for both. Also cheap —
 *                          one GET to an edge hostname, no Worker call, no
 *                          container wake.
 *   GET  ?computerId=...&confirm=display&frameUrl=...
 *                        — the question UNDERNEATH that one: is the desktop
 *                          delivering pixels to a browser? Asks Neko's own
 *                          session bookkeeping whether a WebRTC peer is
 *                          connected. Measured under WebKit, `confirm=frame`
 *                          said yes while the video element had
 *                          `videoWidth: 0` and no `srcObject`, and the shell
 *                          went ready over a blank screen. Answers
 *                          `live`/`blank`/`unknown` — see `confirmDisplay`.
 *                          Two small JSON round trips to the same edge
 *                          hostname; no Worker call, no container wake.
 *                          🔴 z1: this handler now HOLDS for up to
 *                          `DISPLAY_LONGPOLL_HOLD_MS` (4s,
 *                          `cloudflare-guacamole-provider.ts`) re-checking
 *                          internally before answering — well inside the
 *                          `maxDuration` below, which is the one thing that
 *                          must stay true for a hold to ever return rather
 *                          than being killed mid-hold (PLATFORM-NOTES §13).
 *   POST { computerId }  — the long one. Starts/attaches the desktop and
 *                          resolves only at the end, success or a specific
 *                          error. `intent` is forwarded to the procedure:
 *                          `'open'` on the r9 shell's real open (the only ask
 *                          that may start the move, Phase B r9) and `'warm'`
 *                          on the Browser icon's warm (Phase B r8). An open
 *                          refused `computer_rebase_required` (staging, opted-in
 *                          cohort) starts the guarded automatic image update and
 *                          answers the same `computer_updating` wait as
 *                          `../code-preview-url` (`server/shell/image-update-open.ts`).
 *
 * Input is deliberately NOT re-validated here: it is forwarded as given and
 * the procedures' own zod schemas reject anything malformed, surfacing as a
 * 400. One validation implementation, same as one authorization
 * implementation.
 */
export const maxDuration = 300;

async function shellCaller(req: Request) {
    const headers = new Headers(req.headers);
    headers.set('x-trpc-source', 'shell-http');
    const ctx = await createTRPCContext({ headers });
    return { ctx, caller: appRouter.createCaller(ctx, { signal: req.signal }) };
}

/**
 * Cheap health poll for a computer's sandbox — or, with `confirm=frame`, the
 * post-handoff check that the desktop origin is really serving. Neither wakes
 * a container.
 */
export async function GET(req: Request) {
    try {
        const { ctx, caller } = await shellCaller(req);
        if (!ctx.user) return shellUnauthenticated();

        const params = new URL(req.url).searchParams;
        const computerId = params.get('computerId') ?? '';

        if (params.get('confirm') === 'frame') {
            // `frameUrl` is client-supplied and is pinned server-side to this
            // user's own sandbox origin inside the procedure — see
            // `isOwnDesktopOrigin`. Forwarded as given, like every other input
            // on this route: the procedure's zod schema is the one validator.
            const confirmation = await caller.cloudflareGuacamole.confirmFrame({
                computerId,
                frameUrl: params.get('frameUrl') ?? '',
            });
            return shellJson({ ok: true, ...confirmation });
        }

        if (params.get('confirm') === 'display') {
            // Same pin, same forwarding rule. See `confirmDisplay`.
            const observation = await caller.cloudflareGuacamole.confirmDisplay({
                computerId,
                frameUrl: params.get('frameUrl') ?? '',
            });
            return shellJson({ ok: true, ...observation });
        }

        const status = await caller.cloudflareGuacamole.status({ computerId });

        return shellJson(status);
    } catch (err) {
        return shellErrorResponse(err, 'GET /api/shell/desktop');
    }
}

/**
 * Start (or attach to) the computer's desktop and return its preview URL.
 * This is the request that can take ~22s cold — see `maxDuration` above.
 */
export async function POST(req: Request) {
    try {
        // Authenticate BEFORE parsing the body. An unauthenticated caller
        // should learn exactly one thing — that they are not signed in — not
        // whether their JSON happened to be well-formed.
        const { ctx, caller } = await shellCaller(req);
        if (!ctx.user) return shellUnauthenticated();

        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);
        }

        const { computerId = '', sessionId, screen, intent } = (body ?? {}) as {
            computerId?: string;
            sessionId?: string;
            /**
             * The shape the shell measured for the box the stream will occupy.
             * Forwarded VERBATIM and unvalidated, exactly like every other
             * input on this route — `cloudflareGuacamole.previewUrl` types it
             * `z.unknown()` and `resolveScreenRequest` is its one validator.
             *
             * 🔴 An absent or malformed value must NOT fail this request. The
             * desktop is the point; its resolution is not. See the procedure's
             * own comment on why the schema is `unknown` rather than an object.
             */
            screen?: unknown;
            /**
             * Phase B (REVERSE-MOVE-CONTRACT §5.9): `'open'` on the r9 shell's
             * real open (r9: the opt-in trigger), `'warm'` on the Browser
             * icon's warm (`shell/ezil/warm.js`, r8 Option C), which is not an
             * open. Forwarded VERBATIM, like `screen`: the procedure types it
             * `z.unknown()` and reads only `=== 'open'` and `=== 'warm'`.
             */
            intent?: unknown;
        };

        const db = ctx.db as unknown as PlacementDb;
        // Only the image update this route adds is denied to a cross-origin write (as the Code open gates its preload);
        // the wake/warm itself keeps its established path.
        const updateIntent = isCrossOriginWrite(req) ? undefined : intent;
        // The owner's own first-party open, from the request itself (never its body): the only ask that carries the staging
        // retained boot flag (aws-stage-retained-boot.ts), and the only one a staging owner update permit
        // (aws-owner-update-permit.ts) can lift the operations pause for, as on the Code open.
        const firstParty = isStageFirstPartyOpen(req, intent, !!ctx.delegation);
        const opener = firstParty
            ? appRouter.createCaller({ ...ctx, stageRetainedBootOpen: true }, { signal: req.signal }) : caller;
        let preview: unknown;
        try {
            preview = await opener.cloudflareGuacamole.previewUrl({
                // The session id is a correlation key only; it defaults to the
                // computer id, so one computer's requests correlate in logs.
                sessionId: sessionId ?? computerId,
                computerId,
                screen,
                intent,
            });
        } catch (error) {
            // An automatic image update holds the placement: an owner open joins it (never starts one).
            const joined = await imageUpdateForOpenError(db, computerId, ctx.user.id, updateIntent, error, firstParty);
            if (joined) return joined;
            throw error;
        }
        // A STOPPED AWS computer on an older lower is refused before any lease (`computer_rebase_required`):
        // an owner open starts the same guarded update the Code open does. A warm never does.
        const started = await imageUpdateForOpenAnswer(db, computerId, ctx.user.id, updateIntent, preview, firstParty);
        if (started) return started;

        return shellJson(preview);
    } catch (err) {
        return shellErrorResponse(err, 'POST /api/shell/desktop');
    }
}
