/**
 * Cloudflare Guacamole/Neko Sandbox tRPC Router
 *
 * The bridge between an authenticated computer owner and the `worker/`
 * Cloudflare Worker that actually runs their desktop.
 *
 * Procedures:
 *   cloudflareGuacamole.isConfigured   — check whether env vars are present
 *   cloudflareGuacamole.previewUrl     — get/create a desktop preview URL
 *   cloudflareGuacamole.appPreviewUrl  — mint a fresh app-preview window URL
 *   cloudflareGuacamole.codePreviewUrl — mint a fresh code-server window URL
 *   cloudflareGuacamole.status         — health-check a computer's sandbox
 *   cloudflareGuacamole.terminate      — request sandbox teardown
 *   cloudflareGuacamole.reportActivity — record that a human is present (container-billing fix)
 *
 * Security:
 *   - The Worker URL and HMAC secret NEVER reach the browser.
 *   - The browser only receives the opaque preview URL and provider metadata.
 *   - All calls to the Worker are server-side only.
 *   - `previewUrl`/`status`/`terminate` all derive the sandbox id from the
 *     AUTHENTICATED `ctx.user.id` + an ownership-checked computer id (via
 *     `computer.get` below) — a caller can only ever operate on their own
 *     computer's sandbox.
 *
 * Carried and simplified from EBuilder's
 * `apps/web/client/src/server/api/routers/cloudflare-guacamole.ts`
 * (authored post-Onlook-import, listed as safe to carry). See
 * `server/lib/cloudflare-guacamole-provider.ts`'s doc comment for what was
 * dropped and why (app-preview bootstrap, Twen orchestration, the Azure
 * dual-desktop-mode machinery — none of it applies to this repo, which has
 * exactly one desktop mode and one provider).
 */

import { TRPCError } from '@trpc/server';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

import { computers } from '@/server/db/schema';
import { getBillingDeps } from '@/server/billing/deps';
import { gateComputerStart } from '@/server/billing/v2/compute-access';
import { aiIncludedModelsFor } from '@/server/billing/v3/ai-models';
import { enqueueFreeAiCreditsFor } from '@/server/billing/ai-balance';
import { aiCreditsPendingFor } from '@/server/billing/ai-credits-pending';
import { billingComputeMeter } from '@/server/billing/v2/compute-meter';
import { recordComputeMeter } from '@/server/billing/v2/compute-meter-observation';
import { syncAiCredential } from '@/server/lib/ai-credential';
import { liveComputersOf, pickDefaultComputer, stampOpened } from './computer-store';

/** Loaded on use: the Supabase server module validates the server env at import time. */
const supabaseServerClient = async () => (await import('@/utils/supabase/server')).createClient();
import {
    APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS,
    composeAppPreviewBootstrapUrl,
    composeAppPreviewOrigin,
    composeBrowserDesktopUrl,
    composeCodePreviewOrigin,
    confirmDesktopFrame,
    deriveGuacamoleSandboxId,
    deriveNekoAdminValue,
    describeAppliedScreen,
    enableImplicitHosting,
    FOCUSABLE_APPS,
    isOwnDesktopOrigin,
    mintAppPreviewBootstrapToken,
    newCorrelationId,
    parseRequestedScreen,
    probeDesktopDisplayLongPoll,
    probeDesktopFrame,
    readDesktopScreen,
    readWorkerBridgeUrl,
    requestGuacamoleFocusApp,
    requestRelayRefresh,
    readGuacamoleScreen,
    requestGuacamoleScreen,
    resolveCloudflareGuacamoleConfig,
    resolveScreenRequest,
    fitScreenRequest,
    surfacePreviewErrorAsValue,
} from '@/server/lib/cloudflare-guacamole-provider';
import { controlTargetFor, type ControlTarget } from '@/server/lib/compute/aws-control-auth';
import { failureFields, failureReason, FailureDiagnosticsError, isCorrelationId } from '@/server/lib/failure-diagnostics';
import { stampTrace } from '@/server/lib/trace-context';
import { awsPreviewRefusal, awsPreviewTunnelLost, prepareAwsPoolSession, requestAwsPreview, waitForAwsPreviewPlacement, type AwsPreviewResult } from '@/server/lib/compute/aws-preview';
import { isPlacementReadEnabled } from '@/server/lib/compute/aws-config';
import { PlacementOwnerError, readPlacement, type PlacementExecutor } from '@/server/lib/compute/placement';
import { resetCapacityAttempt } from '@/server/lib/compute/aws-pool-demand';
import {
    awsPreviewAnswer, awsStatusAnswer, cloudflareMigrationAnswer, computerStoppedAnswer, hostReplacementAnswer, replaceLostAwsHost, REVERSE_WARM_HELD,
    reverseMoveAnswer, reverseMoveOnOpen, routeComputer, stopCooldownAnswer, withAwsFailureDiagnostics,
} from './compute-dispatch';
import type { PlacementDb } from '@/server/lib/compute/placement';
import type { ComputeProvider } from '@/server/lib/compute/provider';
import { stopComputerForPolicy } from '@/server/lib/compute/stop-policy';
import { codeFolderAnswer, parseCodeFolderAsk } from '@/server/lib/compute/code-folder';
import { FILES_OPS, requestFiles } from '@/server/lib/compute/files';
import { createTRPCRouter, protectedProcedure } from '../trpc';

/** Ownership check shared by every procedure below — never trust a bare computerId. */
async function assertOwnedComputer(
    db: typeof import('@/server/db').db,
    userId: string,
    computerId: string,
): Promise<void> {
    const computer = await db.query.computers.findFirst({
        where: and(eq(computers.id, computerId), eq(computers.userId, userId), isNull(computers.deletedAt)),
        columns: { id: true },
    });
    if (!computer) {
        // NOT_FOUND, never FORBIDDEN — mirrors computer.get's anti-enumeration contract.
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
    }
    if (isPlacementReadEnabled(process.env)) {
        try {
            // A re-inserted computer row cannot disclose another owner's image job.
            // This also gates controls and frame probes that do not use routeComputer.
            await readPlacement(db as unknown as PlacementExecutor, computerId, userId);
        } catch (err) {
            if (err instanceof PlacementOwnerError) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
            throw err;
        }
    }
}

/**
 * The control target (sandbox name + Worker auth) for an owned computer's screen, focus or
 * relay call: v2 `aws-ec2` claims for an AWS placement, so the Worker refuses rather than
 * waking a Cloudflare sandbox when its tunnel is gone; the legacy v1 path otherwise. A
 * placement owned by someone else looks absent (NOT_FOUND), as in `routeComputer`.
 */
async function controlTarget(db: typeof import('@/server/db').db, userId: string, computerId: string): Promise<ControlTarget> {
    try {
        return await controlTargetFor(db as unknown as PlacementExecutor, { userId, computerId });
    } catch (err) {
        if (err instanceof PlacementOwnerError) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
        throw err;
    }
}

// One lazy factory for router metering; tests can mock billingComputeMeter.
const getComputeMeter = () => billingComputeMeter();

const LOG_CODE = /^[a-z0-9_]{1,64}$/;
/**
 * Round 6 (R3-2/R3-8): one JSON line per non-ok answer to an AWS computer's desktop, app or Code ask, so a
 * wait that never mints is in the web log (live 10-30 05:42-05:44Z: Code was answered "starting" every ~2 s
 * for two minutes and nothing was written). `reason` is the preview's own refusal reason when it ran
 * (`awsPreviewRefusal`: a category or an allow-listed Worker code, `status` the Worker's HTTP status), else
 * the answer's own server code (an ensure refusal, the stop hold, a billing refusal). Bounded codes only:
 * no URL, token, body or full id. `ms` is this ask's time on the server.
 */
function awsAnswered<T extends { ok: boolean }>(kind: string, surface: 'desktop' | 'app' | 'code', computerId: string, answer: T,
    startedAt: number, preview?: AwsPreviewResult): T {
    if (kind !== 'aws-ec2' || answer.ok) return answer;
    const own = answer as { error?: unknown; errorCode?: unknown; correlationId?: unknown };
    const refusal = preview ? awsPreviewRefusal(preview) : undefined;
    const code = (value: unknown) => typeof value === 'string' && LOG_CODE.test(value) ? value : 'other';
    console.info(JSON.stringify(stampTrace({ event: 'aws-preview', surface, computer: computerId.toLowerCase().slice(0, 8), status: refusal?.status ?? null,
        error: code(own.errorCode), reason: code(refusal?.reason ?? own.error),
        // Round 6: the Worker's allow-listed `aws_desktop_starting` reason (config_pending, code_starting, …) when it gave one.
        ...(refusal?.detail ? { detail: code(refusal.detail) } : {}),
        // TRACE-PLAN Phase 0: the id this answer carries (`withAwsFailureDiagnostics`, `sandbox_starting` included), so the
        // shell's `serverCorrelationId` names this line. Absent when the answer carries none (billing, stop hold, move).
        ...(isCorrelationId(own.correlationId) ? { correlationId: own.correlationId } : {}), ms: Date.now() - startedAt })));
    return answer;
}

/**
 * Incident da062ae8 (FIX-DESIGN §1b): the one shared step after every AWS preview (desktop, app, Code). When the Worker
 * judged this epoch's tunnel lost (`aws_tunnel_lost`, re-read as the current epoch), start the epoch's one host
 * replacement. Awaited (a few reads, one EC2 describe, one CAS; the stop and wake run after the answer), and never
 * changes the answer: it is already `sandbox_starting` with the launch budget.
 */
async function replaceOnTunnelLoss(db: unknown, computer: { userId: string; computerId: string }, preview: AwsPreviewResult | undefined): Promise<void> {
    const lost = preview ? awsPreviewTunnelLost(preview) : undefined;
    if (!lost) return;
    try { await replaceLostAwsHost(db as PlacementDb, computer, lost); } catch { /* the answer stands */ }
}

/**
 * Phase B (REVERSE-MOVE-CONTRACT §5.3, r6): the reverse provider's own ensure answer, as a value with `computeMoving` or
 * `computeMoveNeedsAttention`, WITHOUT `awsPreviewAnswer`'s rewrite: `error` keeps the provider code, which is the reason
 * `awsAnswered` logs. The ensure of a reverse provider is a constant: it never boots, adopts or reaches the Worker.
 */
async function reverseRouteAnswer(provider: ComputeProvider, correlationId: string, computer: { userId: string; computerId: string }) {
    const result = await provider.ensure({ correlationId }, computer, { sessionId: computer.computerId, desktopMode: 'neko' });
    // Unreachable: both reverse providers answer a refusal. Never let an ok through as an open.
    if (result.ok) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'reverse_move_answer' });
    return reverseMoveAnswer(result);
}

export const cloudflareGuacamoleRouter = createTRPCRouter({
    relayState: protectedProcedure.input(z.object({ computerId: z.string().uuid() }))
        .query(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db,ctx.user.id,input.computerId);
            const config = resolveCloudflareGuacamoleConfig();
            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            if (!config.isConfigured || !hmacSecret) return { ok:false as const,error:'relay_not_configured' };
            const target = await controlTarget(ctx.db,ctx.user.id,input.computerId);
            return requestRelayRefresh(config,hmacSecret,target.sandboxName,newCorrelationId(),undefined,target.auth);
        }),
    refreshRelay: protectedProcedure.input(z.object({ computerId: z.string().uuid(), runtimeId: z.string().regex(/^[a-f0-9]{32}$/) }))
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db,ctx.user.id,input.computerId);
            const config = resolveCloudflareGuacamoleConfig();
            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            if (!config.isConfigured || !hmacSecret) return { ok:false as const,error:'relay_not_configured' };
            const target = await controlTarget(ctx.db,ctx.user.id,input.computerId);
            return requestRelayRefresh(config,hmacSecret,target.sandboxName,newCorrelationId(),input.runtimeId,target.auth);
        }),
    /**
     * Check whether the desktop provider is configured. Safe to call from
     * the browser — returns only boolean metadata, never secret values or
     * internal URLs.
     */
    isConfigured: protectedProcedure.query(() => {
        const config = resolveCloudflareGuacamoleConfig();
        return {
            isConfigured: config.isConfigured,
            hasHmacSecret: config.hasHmacSecret,
            provider: 'cloudflare-guacamole' as const,
        };
    }),

    /**
     * Get or create a desktop preview URL for the given computer. Returns a
     * preview URL the desktop canvas iframe embeds.
     */
    previewUrl: protectedProcedure
        .input(
            z.object({
                sessionId: z.string().uuid(),
                computerId: z.string().uuid(),
                /**
                 * The shape the shell wants its desktop to boot at, measured
                 * from the box the stream will actually occupy.
                 *
                 * 🔴 `z.unknown()`, NOT a `{width,height}` schema, and that is
                 * the whole backward-compatibility guarantee rather than
                 * laziness. A zod object here would 400 the ENTIRE desktop boot
                 * for a client whose measurement came out as `NaN` or a string
                 * — turning a cosmetic sizing miss into "your computer will not
                 * start". `resolveScreenRequest` is the single validator, it
                 * accepts only plain integers, and everything it rejects
                 * becomes `source: 'default'`, i.e. exactly today's 1920x1080
                 * behaviour. Absent behaves identically, which is what lets an
                 * OLD cached bundle keep working against this server.
                 */
                screen: z.unknown().optional(),
                /**
                 * Phase B (REVERSE-MOVE-CONTRACT §5.9). **[r9] Opt-in:** only `'open'` (the shell's real open, sent by
                 * the r9 shell and nothing else) may start the move. **[r8] `'warm'`** marks the Browser icon's warm
                 * (shell `warm.js`, a hover or press), which is not an open (Option C). No value (every pre-r9 shell
                 * tab, the legacy canvas, any other client) or any other value is today's open: the D16 hold, never a
                 * move. `z.unknown()` for the same reason as `screen`: never a 400 of the whole desktop boot.
                 */
                intent: z.unknown().optional(),
            }),
        )
        .query(async ({ ctx, input, signal }) => {
            const startedAt = Date.now();
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);
            // Starting this computer's desktop is choosing it: remember it.
            await stampOpened(ctx.db, ctx.user.id, input.computerId, { throttled: false });

            // Decided BEFORE the Worker call, because it is an input to the
            // container's boot env, and reported afterwards so the shell can
            // letterbox to what it actually got rather than to what it asked
            // for. `source` is the difference between those two.
            const screen = resolveScreenRequest(input.screen);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    error: 'cloudflare_guacamole_not_configured',
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            const correlationId = newCorrelationId();

            const computer = { userId: ctx.user.id, computerId: input.computerId };
            const ensureOptions = {
                sessionId: input.sessionId,
                desktopMode: 'neko' as const,
                // 🔴 OMITTED, not defaulted, when nothing usable was asked
                // for. The Worker only injects `NEKO_SCREEN` when this
                // field is present, so a `default` resolution produces a
                // byte-for-byte identical container to the one this
                // codebase booted before the field existed.
                ...(screen.source === 'default'
                    ? {}
                    : { screen: { width: screen.width, height: screen.height } }),
            };
            // Phase B (D20, REVERSE-MOVE-CONTRACT §5.9): the next open of a held Free computer starts the move to the Free
            // computer. It runs here, before routing, and fails closed; routing then answers the reverse waiting provider.
            // r9 (lead ruling): OPT-IN. Only `intent: 'open'`, which only the r9 shell sends on a real open, runs the
            // trigger. No intent (a tab still running a pre-r9 bundle, whose hover warm sends none; the legacy canvas; any
            // other client) or any other value skips it: today's open, the D16 hold, never a move.
            // r8 (Option C): the Browser icon's warm (hover or press, shell warm.js, `intent: 'warm'`) is not an open. On a
            // computer whose open would start the move it creates no row and boots nothing: it gets the stop hold's
            // `computer_stopped` value, which the warm drops and no window is handed (`warm.js` claim() asks a real open).
            // Any other warm runs exactly as before. Whatever the intent, an in-flight row still answers the move right after routing.
            if (input.intent === 'open' || input.intent === 'warm') {
                const triggered = await reverseMoveOnOpen(ctx.db as unknown as PlacementDb, computer, ctx.user, {},
                    { warm: input.intent === 'warm' });
                if (triggered === REVERSE_WARM_HELD) return computerStoppedAnswer();
            }
            // P3: the provider THIS computer lives on (Cloudflare unless its placement says otherwise).
            const routed = await routeComputer(ctx.db, computer, { pinCloudflare: true }); // starts a sandbox: pin a no-row Cloudflare computer first
            // 🔴 Phase B (§5.3): a computer in a move answers the move right after routing: before the billing gate (a held
            // Free user's gate would refuse it as `billing_*` and break the move overlay), the credential sync and any Worker call.
            if (routed.kind === 'aws-ec2' && routed.reverse) return awsAnswered(routed.kind, 'desktop', input.computerId,
                await reverseRouteAnswer(routed.provider, correlationId, computer), startedAt);
            const billingDeps = getBillingDeps();
            const gate = await gateComputerStart({ deps: billingDeps, ...computer, kind: routed.kind,
                instanceType: routed.kind === 'aws-ec2' ? routed.instanceType : null, now: billingDeps.now() });
            if (!gate.allowed) return awsAnswered(routed.kind, 'desktop', input.computerId, {
                ok: false as const, error: `billing_${gate.reason}`, errorCode: `billing_${gate.reason}`,
                billingRefusal: gate.reason, provider: 'cloudflare-guacamole' as const,
            }, startedAt);
            // A new Free account's starter credits, before its first AI request (idempotent; never blocks the open).
            await enqueueFreeAiCreditsFor(billingDeps, ctx.user.id);
            // EZiL Chat: AWS and Cloudflare computers share the per-computer credential store.
            await syncAiCredential({
                config, hmacSecret,
                sandboxName: deriveGuacamoleSandboxId(ctx.user.id, input.computerId),
                userId: ctx.user.id, headers: ctx.headers, supabase: supabaseServerClient,
                includedModels: () => aiIncludedModelsFor(ctx.user.id),
                creditsPending: () => aiCreditsPendingFor(ctx.user.id),
            });
            if (routed.kind === 'aws-ec2') {
                // da062ae8: a lost-tunnel replacement in flight is the server's to drive: answer it, never wake it here.
                const replacing = await hostReplacementAnswer(ctx.db as unknown as PlacementExecutor, computer);
                if (replacing) return awsAnswered(routed.kind, 'desktop', input.computerId,
                    withAwsFailureDiagnostics(replacing, correlationId, 'cloudflareGuacamole.previewUrl'), startedAt);
                let preview: AwsPreviewResult | undefined;
                const answer = await awsPreviewAnswer(
                    await routed.provider.ensure({ correlationId }, computer, ensureOptions),
                    async () => (preview = await requestAwsPreview(ctx.db, computer, ensureOptions, config, hmacSecret, correlationId)),
                    () => prepareAwsPoolSession(ctx.db, computer, ensureOptions, config, hmacSecret, correlationId),
                    { wait: () => waitForAwsPreviewPlacement(ctx.db, computer, signal),
                        ensure: () => routed.provider.ensure({ correlationId }, computer, ensureOptions), signal },
                );
                await replaceOnTunnelLoss(ctx.db, computer, preview);
                return awsAnswered(routed.kind, 'desktop', input.computerId,
                    withAwsFailureDiagnostics(answer, correlationId, 'cloudflareGuacamole.previewUrl'), startedAt, preview);
            }
            const result = await routed.provider.ensure({ correlationId }, computer, ensureOptions);
            const migrating = cloudflareMigrationAnswer(result);
            if (migrating) return migrating;
            // This branch is Cloudflare-only, after admission and a provider readiness signal.
            if (result.ok && (result.guacamoleUrl || result.appPreviewUrl || result.codePreviewUrl)) {
                const metered = await recordComputeMeter(() => getComputeMeter().ready({
                    ...computer, size: 'free-cf', readyAt: new Date(), overheadSeconds: 0,
                }));
                if (metered === 'concurrent' && billingDeps.config.enforcementEnabled) {
                    await stopComputerForPolicy(ctx.db, computer, 'user_stop', { correlationId });
                    return { ok: false as const, error: 'billing_concurrent_limit', errorCode: 'billing_concurrent_limit',
                        billingRefusal: 'concurrent_limit' as const, provider: 'cloudflare-guacamole' as const };
                }
            }

            if (!result.ok) {
                const logSafe = result.error.slice(0, 200);
                // FEEDBACK-DIAG: the allowlisted underlying cause, on this log
                // line AND on the answer, beside the id that names this line.
                const reason = failureReason(result.reason) ?? failureReason(result.errorCode);
                console.error('[cloudflareGuacamole.previewUrl] worker error', {
                    correlationId,
                    computerId: input.computerId,
                    error: logSafe,
                    errorCode: result.errorCode,
                    retryable: result.retryable,
                    reason,
                });

                // Throwing is not neutral: a thrown error is the only thing
                // TanStack Query retries, so anything thrown here is
                // re-attempted before the user sees a word. Right for a
                // transient failure, wrong for a deterministic one — a `400
                // missing_project_id`, a rejected HMAC signature, a
                // `CustomDomainRequiredError` all return the same answer
                // however many times they are asked. So `retryable: false`
                // comes back as a VALUE, which cannot be retried by
                // construction, alongside the operational codes that already
                // did. See `isRetryablePreviewErrorCode` in the provider.
                if (surfacePreviewErrorAsValue(result.errorCode, result.retryable)) {
                    return {
                        ok: false as const,
                        error: logSafe,
                        errorCode: result.errorCode,
                        provider: 'cloudflare-guacamole' as const,
                        ...failureFields({ reason, correlationId }),
                    };
                }

                throw new TRPCError({
                    code: 'BAD_GATEWAY',
                    message: `Desktop Worker returned an error (correlationId=${correlationId}). Check server logs for details.`,
                    // The 5xx message is replaced with a generic one on the way
                    // out (`shellErrorResponse`); the cause carries what survives.
                    cause: new FailureDiagnosticsError({ reason, correlationId }),
                });
            }

            const sandboxId = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);
            const composedGuacamoleUrl = composeBrowserDesktopUrl(
                result.guacamoleUrl,
                hmacSecret,
                sandboxId,
            );

            // 🔴 THE HANDOFF CHECK. Everything above proves the Worker
            // registered a preview port and gave us a URL. None of it proves a
            // browser pointed at that URL gets a desktop — the Worker's own
            // `guacamoleRunning` is read out of Durable Object storage and
            // never travels through the edge, so a broken edge route reports
            // healthy forever. Observed live 2026-07-31: `guacamoleRunning:
            // true` alongside HTTP 500 "Proxy routing error" on every request
            // to the preview host, with both surfaces reporting success over
            // it. Ask the origin directly, before the URL is handed out.
            //
            // Deliberately BEFORE `enableImplicitHosting` rather than after:
            // that handshake talks to the same origin and would otherwise burn
            // up to its own 8s budget failing against a host we already know is
            // not answering.
            //
            // 🔴 `confirmDesktopFrame`, NOT `probeDesktopFrame`. The single
            // 6-second GET this used to be was deciding 38% of desktop
            // launches: in all ten observed production failures the Worker had
            // SUCCEEDED and the port was exposed, and what failed was this one
            // probe catching a `404 INVALID_TOKEN` / `410 STALE_PREVIEW_URL` /
            // `500 Container suddenly disconnected` that the edge returns for
            // well under a second during a normal boot transition. The
            // discriminator: `codePreviewUrl` has no probe at all and minted
            // fine on the same sandbox in the same seconds. See
            // `confirmDesktopFrame`'s own header for the full mechanism and
            // for why it costs nothing on a healthy boot.
            const frame = await confirmDesktopFrame(result.guacamoleUrl);
            if (!frame.alive) {
                console.error('[cloudflareGuacamole.previewUrl] desktop origin did not confirm', {
                    correlationId,
                    computerId: input.computerId,
                    reason: frame.reason,
                    status: frame.status,
                    detail: frame.detail,
                    attempts: frame.attempts,
                    elapsedMs: frame.elapsedMs,
                });
                // A VALUE, not a throw: the canvas retries thrown errors, and
                // hammering a broken edge route three times before the user
                // hears anything helps nobody. `desktop_unreachable` has its
                // own honest copy and its own Retry button.
                const frameError = `desktop_frame_${frame.reason}${frame.status ? `_${frame.status}` : ''}`;
                return {
                    ok: false as const,
                    error: frameError,
                    errorCode: 'desktop_unreachable' as const,
                    // FEEDBACK-DIAG: the line logged above carries this id.
                    ...failureFields({ reason: failureReason(frameError), correlationId }),
                    // 🔴 THE OBSERVATION, ON THE WIRE. Before this, ten
                    // production failures were indistinguishable: every one
                    // arrived as a bare `desktop_unreachable` and nobody could
                    // say which of 404/410/500 the probe had actually seen, or
                    // whether it had asked once or twenty times. These three
                    // fields are what turns the next occurrence into a
                    // diagnosis instead of another investigation.
                    frameReason: frame.reason,
                    frameStatus: frame.status,
                    frameAttempts: frame.attempts,
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            // Make the desktop respond to a plain click before the browser is
            // told where it is. This is one person's own computer, so control
            // must not be a handshake — see `enableImplicitHosting`. It runs
            // HERE, not in the browser, for two reasons: the admin credential
            // must never leave the server, and the client reads the flag once
            // at websocket init, so it has to be true before the iframe
            // exists. It never throws; a failure downgrades to 'manual' and
            // the canvas says so out loud rather than shipping a desktop that
            // silently ignores clicks.
            const controlMode =
                result.mode === 'local-dev-stub'
                    ? ('manual' as const)
                    : await enableImplicitHosting(
                          result.guacamoleUrl,
                          hmacSecret ? deriveNekoAdminValue(hmacSecret, sandboxId) : 'admin',
                      );
            if (controlMode !== 'implicit') {
                console.warn('[cloudflareGuacamole.previewUrl] implicit hosting unavailable', {
                    correlationId,
                    computerId: input.computerId,
                });
            }

            // 🔴 WHAT THE SCREEN ACTUALLY IS, not what we asked for.
            //
            // `NEKO_SCREEN` is a REQUEST. What the X server did with it is a
            // separate fact, and measurably not always the same one: Xvfb
            // floors the screen width to a multiple of 8 and reports success.
            // Every mode in `SCREEN_MODES` is 8-aligned so that cannot bite —
            // but the shell letterboxes to whatever this field says, and a
            // wrong value here IS the bug this change exists to remove, so it
            // is observed rather than argued.
            //
            // 🔴 SKIPPED ENTIRELY when nothing was asked for. That keeps the
            // legacy path (old bundle, unmeasurable environment) at exactly
            // its previous cost — this adds a round trip only to the requests
            // that are actually doing the new thing. The token was cached by
            // `enableImplicitHosting` moments ago, so it is one small GET to an
            // origin already proven to answer, bounded at
            // `SCREEN_READBACK_TIMEOUT_MS`. Its real cost has NOT been measured.
            let appliedScreen = screen;
            if (screen.source !== 'default' && result.mode !== 'local-dev-stub') {
                const observed = await readDesktopScreen(
                    result.guacamoleUrl,
                    hmacSecret ? deriveNekoAdminValue(hmacSecret, sandboxId) : 'admin',
                );
                if (observed) {
                    // Compared against the SHELL's original ask, not against
                    // the snap: `requested` means "you got the shape you asked
                    // for", which is the only thing the shell can act on.
                    appliedScreen = describeAppliedScreen(parseRequestedScreen(input.screen), observed);
                    if (observed.width !== screen.width || observed.height !== screen.height) {
                        console.warn('[cloudflareGuacamole.previewUrl] screen differs from the mode requested', {
                            correlationId,
                            computerId: input.computerId,
                            asked: `${screen.width}x${screen.height}`,
                            observed: `${observed.width}x${observed.height}`,
                        });
                    }
                } else {
                    // Unverified. Downgrade any `requested` claim to `snapped`
                    // rather than telling the shell its ask was honoured on the
                    // strength of having sent an environment variable.
                    appliedScreen = { ...screen, source: screen.source === 'requested' ? 'snapped' : screen.source };
                }
            }

            return {
                ok: true as const,
                correlationId,
                guacamoleUrl: composedGuacamoleUrl,
                relay: result.relay,
                expiresAt: result.expiresAt,
                provider: 'cloudflare-guacamole' as const,
                mode: result.mode,
                workspace: result.workspace,
                controlMode,
                // What we actually observed, with its status line, so the
                // client's `ready` is traceable to a real HTTP answer rather
                // than to this procedure having returned at all. Unreachable
                // as `false` — the guard above returns early — but typed as
                // the observation it is, not as a constant.
                frame: { confirmed: frame.alive, status: frame.status, observedAt: Date.now() },
                // What the desktop was ACTUALLY booted at, and why. The shell
                // cannot read this from the DOM — the stream is a cross-origin
                // iframe and its `<video>` is unreachable by construction — so
                // this field is the only way `fit_stream` can letterbox to the
                // real aspect instead of assuming 16:9.
                //
                // 🔴 Reported even when it is the default, so a client can tell
                // "the server considered my ask and declined" from "the server
                // is too old to have considered it" (the field is absent).
                screen: appliedScreen,
            };
        }),

    /**
     * Mint a fresh app-preview ("Option D" dev-server) window URL for the
     * given computer's sandbox.
     *
     * 🔴 Called PER WINDOW-OPEN, and refetched roughly every 50s by the
     * client while the window stays open — NEVER cached in
     * `/api/shell/session`'s boot payload. The minted bootstrap token has a
     * 5-minute TTL (`APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS`); a token
     * minted once at boot and used minutes later — or held across a
     * long-open window without ever being refreshed — would already be
     * expired by the time it is actually used. Refetching well inside the
     * TTL keeps a fresh token ready for every reload the window might need,
     * without ever running the clock down to the wire.
     *
     * Reuses the exact SAME `/sandbox/preview` Worker call `previewUrl`
     * above makes (idempotent, and cheap once the desktop is warm —
     * `ensureDesktop`'s already-exposed fast path in `worker/src/index.ts` —
     * but able to cold-boot the container on the very first call), which is
     * why `../../../app/api/shell/preview-url/route.ts` needs the same
     * extended `maxDuration` as `../desktop/route.ts`.
     */
    appPreviewUrl: protectedProcedure
        .input(z.object({ computerId: z.string().uuid() }))
        .query(async ({ ctx, input }) => {
            const startedAt = Date.now();
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    error: 'cloudflare_guacamole_not_configured',
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            const correlationId = newCorrelationId();

            const computer = { userId: ctx.user.id, computerId: input.computerId };
            // Same correlation convention as `../desktop/route.ts`'s
            // POST handler: defaulting sessionId to the computer id
            // when the shell has no separate session concept for it.
            const ensureOptions = { sessionId: input.computerId, desktopMode: 'neko' as const };
            const routed = await routeComputer(ctx.db, computer, { pinCloudflare: true }); // starts a sandbox: pin a no-row Cloudflare computer first
            // 🔴 Phase B (§5.3): the move's answer first (before the gate, the stop hold and the AWS preview).
            if (routed.kind === 'aws-ec2' && routed.reverse) return awsAnswered(routed.kind, 'app', input.computerId,
                await reverseRouteAnswer(routed.provider, correlationId, computer), startedAt);
            const billingDeps = getBillingDeps();
            const gate = await gateComputerStart({ deps: billingDeps, ...computer, kind: routed.kind,
                instanceType: routed.kind === 'aws-ec2' ? routed.instanceType : null, now: billingDeps.now() });
            if (!gate.allowed) return awsAnswered(routed.kind, 'app', input.computerId, {
                ok: false as const, error: `billing_${gate.reason}`, errorCode: `billing_${gate.reason}`,
                billingRefusal: gate.reason, provider: 'cloudflare-guacamole' as const,
            }, startedAt);
            if (routed.kind === 'aws-ec2') {
                // Hotfix r5: a hosted-app poll never restarts a computer that just stopped (da062ae8: except the server's own
                // lost-tunnel stop, which `stopCooldownAnswer` never holds).
                const held = await stopCooldownAnswer(ctx.db, computer);
                if (held) return awsAnswered(routed.kind, 'app', input.computerId, held, startedAt);
                // da062ae8: a lost-tunnel replacement in flight is the server's to drive: answer it, never wake it here.
                const replacing = await hostReplacementAnswer(ctx.db as unknown as PlacementExecutor, computer);
                if (replacing) return awsAnswered(routed.kind, 'app', input.computerId,
                    withAwsFailureDiagnostics(replacing, correlationId, 'cloudflareGuacamole.appPreviewUrl'), startedAt);
                let preview: AwsPreviewResult | undefined;
                const answer = await awsPreviewAnswer(
                    await routed.provider.ensure({ correlationId }, computer, ensureOptions),
                    // Round 6 (seam B): the Worker answers the hosted app once the desktop config is applied, not on its relay.
                    async () => (preview = await requestAwsPreview(ctx.db, computer, { ...ensureOptions, surface: 'app' }, config, hmacSecret, correlationId)),
                    () => prepareAwsPoolSession(ctx.db, computer, ensureOptions, config, hmacSecret, correlationId),
                );
                await replaceOnTunnelLoss(ctx.db, computer, preview);
                return awsAnswered(routed.kind, 'app', input.computerId,
                    withAwsFailureDiagnostics(answer, correlationId, 'cloudflareGuacamole.appPreviewUrl'), startedAt, preview);
            }
            const result = await routed.provider.ensure({ correlationId }, computer, ensureOptions);
            const migrating = cloudflareMigrationAnswer(result);
            if (migrating) return migrating;
            // This branch is Cloudflare-only, after admission and a provider readiness signal.
            if (result.ok && (result.guacamoleUrl || result.appPreviewUrl || result.codePreviewUrl)) {
                const metered = await recordComputeMeter(() => getComputeMeter().ready({
                    ...computer, size: 'free-cf', readyAt: new Date(), overheadSeconds: 0,
                }));
                if (metered === 'concurrent' && billingDeps.config.enforcementEnabled) {
                    await stopComputerForPolicy(ctx.db, computer, 'user_stop', { correlationId });
                    return { ok: false as const, error: 'billing_concurrent_limit', errorCode: 'billing_concurrent_limit',
                        billingRefusal: 'concurrent_limit' as const, provider: 'cloudflare-guacamole' as const };
                }
            }

            if (!result.ok) {
                const logSafe = result.error.slice(0, 200);
                // FEEDBACK-DIAG: the allowlisted underlying cause, on this log
                // line AND on the answer, beside the id that names this line.
                const reason = failureReason(result.reason) ?? failureReason(result.errorCode);
                console.error('[cloudflareGuacamole.appPreviewUrl] worker error', {
                    correlationId,
                    computerId: input.computerId,
                    error: logSafe,
                    errorCode: result.errorCode,
                    retryable: result.retryable,
                    reason,
                });

                // Same value-vs-throw split as `previewUrl` above — a thrown
                // error is what TanStack Query (and this route's own client
                // poller) retries, which is wrong for a deterministic
                // rejection and right for a transient one.
                if (surfacePreviewErrorAsValue(result.errorCode, result.retryable)) {
                    return {
                        ok: false as const,
                        error: logSafe,
                        errorCode: result.errorCode,
                        provider: 'cloudflare-guacamole' as const,
                        ...failureFields({ reason, correlationId }),
                    };
                }

                throw new TRPCError({
                    code: 'BAD_GATEWAY',
                    message: `Desktop Worker returned an error (correlationId=${correlationId}). Check server logs for details.`,
                    // The 5xx message is replaced with a generic one on the way
                    // out (`shellErrorResponse`); the cause carries what survives.
                    cause: new FailureDiagnosticsError({ reason, correlationId }),
                });
            }

            const sandboxId = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);

            // The ONE authoritative NEGATIVE signal `appPreviewExpose` can
            // give: exposure was attempted THIS call and failed. On the
            // warm/fast path the Worker reports `attempted: false` even when
            // a PRIOR call already exposed the port successfully (see
            // `GuacamolePreviewSuccess.appPreviewExpose`'s doc comment in the
            // provider) — so `attempted: false` is never treated as a
            // failure here, only an OBSERVED failure is.
            if (result.appPreviewExpose?.attempted && !result.appPreviewExpose.exposed) {
                console.error('[cloudflareGuacamole.appPreviewUrl] app-preview port exposure failed', {
                    correlationId,
                    computerId: input.computerId,
                    error: result.appPreviewExpose.error,
                });
                return {
                    ok: false as const,
                    error: result.appPreviewExpose.error ?? 'app_preview_expose_failed',
                    errorCode: 'app_preview_unavailable' as const,
                    provider: 'cloudflare-guacamole' as const,
                    ...failureFields({ reason: 'app_preview_expose_failed', correlationId }),
                };
            }

            // 🔴 PREFER THE WORKER'S OWN COMPOSED URL, and read `null` vs
            // `undefined` as the Worker means them.
            //
            // `handlePreview` now composes the whole
            // `…/preview-bootstrap?token=…` URL from the hostname
            // `exposePreviewPort` ACTUALLY produced, so it cannot disagree
            // with the Worker's per-request zone-collapse decision the way a
            // second implementation over here can. It also documents the
            // three-state field deliberately:
            //
            //   string     — use it verbatim;
            //   null       — this Worker knows about the field and is saying
            //                the port is NOT exposed. That is a real negative,
            //                and composing our own URL to paper over it would
            //                hand the user a window that cannot load;
            //   undefined  — the Worker predates the field. App and Worker are
            //                separate deploy targets, so this is a real state
            //                and not a hypothetical: fall back to composing
            //                the URL here, exactly as before.
            const verdict = readWorkerBridgeUrl(result.appPreviewUrl);
            if (verdict.kind === 'refuse') {
                console.error('[cloudflareGuacamole.appPreviewUrl] worker reports the app-preview port is not exposed', {
                    correlationId,
                    computerId: input.computerId,
                });
                return {
                    ok: false as const,
                    error: 'app_preview_port_not_exposed',
                    errorCode: 'app_preview_unavailable' as const,
                    provider: 'cloudflare-guacamole' as const,
                    ...failureFields({ reason: 'app_preview_port_not_exposed', correlationId }),
                };
            }
            if (verdict.kind === 'use') {
                return {
                    ok: true as const,
                    correlationId,
                    appPreviewUrl: verdict.url,
                    expiresAt: Date.now() + APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS,
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const appPreviewOrigin = composeAppPreviewOrigin(result.guacamoleUrl, sandboxId);
            if (!appPreviewOrigin) {
                console.error('[cloudflareGuacamole.appPreviewUrl] could not derive an app-preview origin', {
                    correlationId,
                    computerId: input.computerId,
                });
                return {
                    ok: false as const,
                    error: 'app_preview_origin_unresolvable',
                    errorCode: 'app_preview_unavailable' as const,
                    provider: 'cloudflare-guacamole' as const,
                    ...failureFields({ reason: 'app_preview_origin_unresolvable', correlationId }),
                };
            }

            const token = mintAppPreviewBootstrapToken(hmacSecret, sandboxId);
            const appPreviewUrl = composeAppPreviewBootstrapUrl(appPreviewOrigin, token);

            return {
                ok: true as const,
                correlationId,
                appPreviewUrl,
                expiresAt: Date.now() + APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS,
                provider: 'cloudflare-guacamole' as const,
            };
        }),

    /**
     * Mint a fresh code-server window URL for the given computer's sandbox.
     *
     * MODIFIED BY EZIL 2026-08-01 (T7): this is `appPreviewUrl` above, applied
     * to the code-server bridge instead of the app-preview one — same Worker
     * call, same bootstrap-token contract, same three-state
     * `readWorkerBridgeUrl` reasoning, same "call per window-open, never
     * cache" rule (the whole gap this task closes: the Worker has returned
     * `codePreviewUrl` since Wave A and nothing on the app side ever read it —
     * see `cloudflare-guacamole-provider.ts`'s `GuacamolePreviewSuccess`
     * doc comment).
     *
     * Deliberately a SEPARATE procedure rather than a parameterised
     * `previewUrl({computerId, target})`: the two bridges differ in exactly
     * the fields read off `result` (`codePreviewExpose`/`codePreviewUrl` vs.
     * `appPreviewExpose`/`appPreviewUrl`) and in the fallback compose helper
     * (`composeCodePreviewOrigin` vs. `composeAppPreviewOrigin`) — a shared
     * implementation would need a runtime branch on every one of those, for a
     * function this short. Two readable procedures beat one branchy one.
     *
     * Reuses the exact SAME `/sandbox/preview` Worker call `appPreviewUrl`
     * makes — the Worker mints/returns both bridge URLs on one round trip —
     * which is why `../../../app/api/shell/code-preview-url/route.ts` needs
     * the same extended `maxDuration` as `../preview-url/route.ts`.
     */
    codePreviewUrl: protectedProcedure
        .input(z.object({
            computerId: z.string().uuid(),
            /**
             * Phase B r9 (REVERSE-MOVE-CONTRACT §5.9, opt-in trigger): `'open'` is the r9 shell's Code mint (`apps/code.js`),
             * the only ask that may start the move. Code has no warm, so no value or any other value (`'warm'` included:
             * a pre-r9 shell tab, the SDK's `codeUrl`, any other client) is today's open: the D16 hold, never a move.
             * `z.unknown()`, like `previewUrl`'s `screen` and `intent`: never a 400 of the mint.
             */
            intent: z.unknown().optional(),
            /**
             * Per-tab folder continuity, own files only (the shell never sends it with a project): `{v:1, path}`, the
             * folder this tab's editor last reported. A HINT, checked lexically here (`compute/code-folder.ts`) and
             * resolved by the Worker on the computer itself. `z.unknown()`: never a 400 of the mint; a hint that
             * fails the check is not forwarded and the answer says `invalid`.
             */
            codeFolder: z.unknown().optional(),
        }))
        .query(async ({ ctx, input, signal }) => {
            const startedAt = Date.now();
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);
            // Only after ownership: nothing about the hint is read for someone else's computer.
            const folderAsk = input.codeFolder === undefined ? undefined : parseCodeFolderAsk(input.codeFolder);
            const folderAnswer = (workerAnswer: unknown) => codeFolderAnswer(workerAnswer, input.codeFolder, folderAsk);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    error: 'cloudflare_guacamole_not_configured',
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            const correlationId = newCorrelationId();

            const computer = { userId: ctx.user.id, computerId: input.computerId };
            // The folder hint rides the Code ask only (Cloudflare: the ensure body; AWS: the `surface: 'code'` preview body,
            // never pool preparation). Omitted, never defaulted: no hint is today's body byte for byte.
            const ensureOptions = { sessionId: input.computerId, desktopMode: 'neko' as const, ...(folderAsk ? { codeFolder: folderAsk } : {}) };
            // Phase B (D20, §5.9, r7 fixer, ratified r8): Code is an open of the computer too, so it starts the move as the
            // desktop does ("the next time you open your desktop or Code"). Never within the stop hold: a leftover poll still
            // answers `computer_stopped` below, and no row is created for it.
            // r9 (lead ruling): OPT-IN, as the desktop: only `intent: 'open'` (the r9 shell's Code mint) runs the trigger;
            // anything else is today's open (the D16 hold). Whatever the intent, an in-flight row still answers the move.
            if (input.intent === 'open') {
                await reverseMoveOnOpen(ctx.db as unknown as PlacementDb, computer, ctx.user, {}, { stopCooldown: true });
            }
            const routed = await routeComputer(ctx.db, computer, { pinCloudflare: true }); // starts a sandbox: pin a no-row Cloudflare computer first
            // 🔴 Phase B (§5.3): the move's answer first (before the gate, the stop hold, the credential sync and the AWS preview).
            if (routed.kind === 'aws-ec2' && routed.reverse) return awsAnswered(routed.kind, 'code', input.computerId,
                await reverseRouteAnswer(routed.provider, correlationId, computer), startedAt);
            const billingDeps = getBillingDeps();
            const gate = await gateComputerStart({ deps: billingDeps, ...computer, kind: routed.kind,
                instanceType: routed.kind === 'aws-ec2' ? routed.instanceType : null, now: billingDeps.now() });
            if (!gate.allowed) return awsAnswered(routed.kind, 'code', input.computerId, {
                ok: false as const, error: `billing_${gate.reason}`, errorCode: `billing_${gate.reason}`,
                billingRefusal: gate.reason, provider: 'cloudflare-guacamole' as const,
            }, startedAt);
            // A new Free account's starter credits, before its first AI request (idempotent; never blocks the open).
            await enqueueFreeAiCreditsFor(billingDeps, ctx.user.id);
            // EZiL Chat: AWS and Cloudflare computers share the per-computer credential store.
            const syncCredential = () => syncAiCredential({
                config, hmacSecret,
                sandboxName: deriveGuacamoleSandboxId(ctx.user.id, input.computerId),
                userId: ctx.user.id, headers: ctx.headers, supabase: supabaseServerClient,
                includedModels: () => aiIncludedModelsFor(ctx.user.id),
                creditsPending: () => aiCreditsPendingFor(ctx.user.id),
            });
            if (routed.kind === 'aws-ec2') {
                // Hotfix r5: a hosted-app poll never restarts a computer that just stopped (da062ae8: except the server's own
                // lost-tunnel stop, which `stopCooldownAnswer` never holds).
                const held = await stopCooldownAnswer(ctx.db, computer);
                if (held) return awsAnswered(routed.kind, 'code', input.computerId, held, startedAt);
                // da062ae8: a lost-tunnel replacement in flight is the server's to drive: answer it, never wake it here.
                const replacing = await hostReplacementAnswer(ctx.db as unknown as PlacementExecutor, computer);
                if (replacing) return awsAnswered(routed.kind, 'code', input.computerId,
                    withAwsFailureDiagnostics(replacing, correlationId, 'cloudflareGuacamole.codePreviewUrl'), startedAt);
                // WARM-118: after the ownership and billing gates, the (never-throwing) credential sync overlaps the
                // first ensure. Both settle before any preview or relay preparation; an ensure rejection is rethrown
                // only once the sync has drained, so nothing is left running. Cloudflare keeps its order below.
                const [ensured] = await Promise.allSettled([routed.provider.ensure({ correlationId }, computer, ensureOptions), syncCredential()]);
                if (ensured.status === 'rejected') throw ensured.reason;
                let preview: AwsPreviewResult | undefined;
                const answer = await awsPreviewAnswer(
                    ensured.value,
                    // Round 6 (seam B): the Worker answers Code once the desktop config is applied and code-server answers.
                    async () => (preview = await requestAwsPreview(ctx.db, computer, { ...ensureOptions, surface: 'code' }, config, hmacSecret, correlationId)),
                    () => prepareAwsPoolSession(ctx.db, computer, ensureOptions, config, hmacSecret, correlationId),
                    { wait: () => waitForAwsPreviewPlacement(ctx.db, computer, signal),
                        ensure: () => routed.provider.ensure({ correlationId }, computer, ensureOptions), signal },
                );
                await replaceOnTunnelLoss(ctx.db, computer, preview);
                // Per-tab folder continuity: the Worker's code passes through the preview allowlist (aws-preview.ts);
                // a hint this app refused says `invalid` here. Only on an open, never on a refusal.
                const folded = answer.ok ? { ...answer, ...folderAnswer((answer as { codeFolder?: unknown }).codeFolder) } : answer;
                return awsAnswered(routed.kind, 'code', input.computerId,
                    withAwsFailureDiagnostics(folded, correlationId, 'cloudflareGuacamole.codePreviewUrl'), startedAt, preview);
            }
            await syncCredential();
            const result = await routed.provider.ensure({ correlationId }, computer, ensureOptions);
            const migrating = cloudflareMigrationAnswer(result);
            if (migrating) return migrating;
            // This branch is Cloudflare-only, after admission and a provider readiness signal.
            if (result.ok && (result.guacamoleUrl || result.appPreviewUrl || result.codePreviewUrl)) {
                const metered = await recordComputeMeter(() => getComputeMeter().ready({
                    ...computer, size: 'free-cf', readyAt: new Date(), overheadSeconds: 0,
                }));
                if (metered === 'concurrent' && billingDeps.config.enforcementEnabled) {
                    await stopComputerForPolicy(ctx.db, computer, 'user_stop', { correlationId });
                    return { ok: false as const, error: 'billing_concurrent_limit', errorCode: 'billing_concurrent_limit',
                        billingRefusal: 'concurrent_limit' as const, provider: 'cloudflare-guacamole' as const };
                }
            }

            if (!result.ok) {
                const logSafe = result.error.slice(0, 200);
                // FEEDBACK-DIAG: the allowlisted underlying cause, on this log
                // line AND on the answer, beside the id that names this line.
                const reason = failureReason(result.reason) ?? failureReason(result.errorCode);
                console.error('[cloudflareGuacamole.codePreviewUrl] worker error', {
                    correlationId,
                    computerId: input.computerId,
                    error: logSafe,
                    errorCode: result.errorCode,
                    retryable: result.retryable,
                    reason,
                });

                if (surfacePreviewErrorAsValue(result.errorCode, result.retryable)) {
                    return {
                        ok: false as const,
                        error: logSafe,
                        errorCode: result.errorCode,
                        provider: 'cloudflare-guacamole' as const,
                        ...failureFields({ reason, correlationId }),
                    };
                }

                throw new TRPCError({
                    code: 'BAD_GATEWAY',
                    message: `Desktop Worker returned an error (correlationId=${correlationId}). Check server logs for details.`,
                    // The 5xx message is replaced with a generic one on the way
                    // out (`shellErrorResponse`); the cause carries what survives.
                    cause: new FailureDiagnosticsError({ reason, correlationId }),
                });
            }

            const sandboxId = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);

            // Same rule as `appPreviewUrl`'s `appPreviewExpose` check above:
            // `attempted: false` is never a negative on its own (either
            // guacamole mode has no code-server surface, or a prior call
            // already exposed it and the fast path skipped re-attempting).
            // Only an OBSERVED `attempted: true, exposed: false` is refused.
            if (result.codePreviewExpose?.attempted && !result.codePreviewExpose.exposed) {
                console.error('[cloudflareGuacamole.codePreviewUrl] code-preview port exposure failed', {
                    correlationId,
                    computerId: input.computerId,
                    error: result.codePreviewExpose.error,
                });
                return {
                    ok: false as const,
                    error: result.codePreviewExpose.error ?? 'code_preview_expose_failed',
                    errorCode: 'code_preview_unavailable' as const,
                    provider: 'cloudflare-guacamole' as const,
                    ...failureFields({ reason: 'code_preview_expose_failed', correlationId }),
                };
            }

            // Prefer the Worker's own composed URL; fall back to composing
            // ours only when this Worker predates the field. See
            // `readWorkerBridgeUrl`'s doc comment — same three-state contract
            // `appPreviewUrl` above already relies on.
            const verdict = readWorkerBridgeUrl(result.codePreviewUrl);
            if (verdict.kind === 'refuse') {
                console.error('[cloudflareGuacamole.codePreviewUrl] worker reports the code-preview port is not exposed', {
                    correlationId,
                    computerId: input.computerId,
                });
                return {
                    ok: false as const,
                    error: 'code_preview_port_not_exposed',
                    errorCode: 'code_preview_unavailable' as const,
                    provider: 'cloudflare-guacamole' as const,
                    ...failureFields({ reason: 'code_preview_port_not_exposed', correlationId }),
                };
            }
            if (verdict.kind === 'use') {
                return {
                    ok: true as const,
                    correlationId,
                    codePreviewUrl: verdict.url,
                    // Per-tab folder continuity: the Worker's outcome code only (never a path); a refused hint says so.
                    ...folderAnswer(result.codeFolder),
                    expiresAt: Date.now() + APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS,
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const codePreviewOrigin = composeCodePreviewOrigin(result.guacamoleUrl, sandboxId);
            if (!codePreviewOrigin) {
                console.error('[cloudflareGuacamole.codePreviewUrl] could not derive a code-preview origin', {
                    correlationId,
                    computerId: input.computerId,
                });
                return {
                    ok: false as const,
                    error: 'code_preview_origin_unresolvable',
                    errorCode: 'code_preview_unavailable' as const,
                    provider: 'cloudflare-guacamole' as const,
                    ...failureFields({ reason: 'code_preview_origin_unresolvable', correlationId }),
                };
            }

            const token = mintAppPreviewBootstrapToken(hmacSecret, sandboxId);
            // `folder=` is what makes code-server open with a file tree instead
            // of "You have no recent folders" — see `handlePreviewBootstrap`'s
            // doc comment in `worker/src/preview-bridge.ts` for the full
            // mechanism. This is the FALLBACK branch only (a Worker predating
            // `codePreviewUrl` on the wire); the primary path already gets
            // `folder=` baked in by `worker/src/index.ts`'s `buildBridgeUrl`,
            // which this mirrors using the SAME `workspace.mountPath` the
            // Worker computed and returned on this exact response — never a
            // literal `/workspace` — guarded by the same `mounted` check
            // `buildBridgeUrl` uses, since an unmounted workspace means the
            // container's real root is its own `/home/neko/project` fallback.
            const codeFolder = result.workspace?.mounted && result.workspace.mountPath
                ? { folder: result.workspace.mountPath }
                : undefined;
            const codePreviewUrl = composeAppPreviewBootstrapUrl(codePreviewOrigin, token, '/', codeFolder);

            return {
                ok: true as const,
                correlationId,
                codePreviewUrl,
                // A Worker predating `codePreviewUrl` never resolves a hint: only a refused one is answered (`invalid`).
                ...folderAnswer(undefined),
                expiresAt: Date.now() + APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS,
                provider: 'cloudflare-guacamole' as const,
            };
        }),

    /**
     * Re-confirm, AFTER the handoff, that the frame the browser is showing is
     * still a desktop.
     *
     * `previewUrl` probes the origin before it hands the URL out, which closes
     * the window this defect was found in. It cannot close the one after:
     * the edge route observed failing on 2026-07-31 degraded MID-SESSION, and
     * an iframe's `load` event fires for a 500 error page exactly as it does
     * for a working desktop. So `load` is treated as necessary but not
     * sufficient — the client calls this, and only a positive answer here
     * takes the boot panel down or lights the "Live" pill.
     *
     * Cheap by construction: one HTTP GET to an edge hostname. It does not
     * touch the Worker, does not wake a container, and cannot start one.
     *
     * 🔴 The `frameUrl` is CLIENT-SUPPLIED, which makes a naive implementation
     * an SSRF primitive. `isOwnDesktopOrigin` pins it to this authenticated
     * user's own sandbox hostname under our own Worker's zone; see that
     * function for the two conditions and why neither alone is enough. A URL
     * that fails the guard is answered `confirmed: false` with
     * `reason: 'not_own_origin'` and is never fetched.
     */
    confirmFrame: protectedProcedure
        .input(
            z.object({
                computerId: z.string().uuid(),
                frameUrl: z.string().url().max(2048),
            }),
        )
        .query(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return { confirmed: false as const, reason: 'provider_not_configured' as const };
            }

            let workerHost: string;
            try {
                workerHost = new URL(config.workerUrl).hostname;
            } catch {
                return { confirmed: false as const, reason: 'provider_not_configured' as const };
            }

            const sandboxId = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);
            if (!isOwnDesktopOrigin(workerHost, sandboxId, input.frameUrl)) {
                // Not a refusal to answer — an answer. The browser is showing
                // something that is not this user's desktop, which is exactly
                // the thing we must not call "Live".
                console.warn('[cloudflareGuacamole.confirmFrame] refused a foreign origin', {
                    computerId: input.computerId,
                });
                return { confirmed: false as const, reason: 'not_own_origin' as const };
            }

            const frame = await probeDesktopFrame(input.frameUrl);
            if (frame.alive) {
                return { confirmed: true as const, status: frame.status };
            }
            // Follow-up r5 (ACCEPT-9a755827 A3): name the hop that answered. One line, the
            // computer's prefix, the reason and the ORIGIN status only — never the frameUrl
            // (its bootstrap query is a credential) and never `detail` (it can quote the URL).
            console.info(JSON.stringify({ event: 'frame-confirm', computer: input.computerId.slice(0, 8),
                reason: frame.reason, status: frame.status ?? null }));
            return { confirmed: false as const, reason: frame.reason, status: frame.status };
        }),

    /**
     * Is the desktop actually DELIVERING PIXELS to a browser?
     *
     * `confirmFrame` above answers "is there a desktop at that URL". This
     * answers the question underneath it, and the two are genuinely separable:
     * measured under WebKit, the origin answered 200 and the shell went ready
     * in 4.6s while the `<video>` element had `videoWidth: 0` and no
     * `srcObject` at all. Neko is the only witness — see `probeDesktopDisplay`.
     *
     * 🔴 Same SSRF pin as `confirmFrame`, for the same reason and with more at
     * stake: this one posts the per-sandbox Neko ADMIN credential to whatever
     * origin it is given. `isOwnDesktopOrigin` must gate it, and a refusal here
     * is `unknown` rather than `blank` — refusing to probe is not an
     * observation of anything, and must not be laundered into a failure the
     * user is shown.
     *
     * 🔴 z1: THIS HOLDS, IT DOES NOT JUST ASK ONCE. `probeDesktopDisplayLongPoll`
     * re-checks `is_watching` internally for up to `DISPLAY_LONGPOLL_HOLD_MS`
     * before answering, so a peer that connects mid-hold is caught here rather
     * than by the shell's own next poll a second (or more) later — see that
     * function's header for why only `blank` is worth holding for, and why the
     * hold can never itself manufacture a verdict.
     */
    confirmDisplay: protectedProcedure
        .input(
            z.object({
                computerId: z.string().uuid(),
                frameUrl: z.string().url().max(2048),
            }),
        )
        .query(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return { display: 'unknown' as const, reason: 'provider_not_configured' as const };
            }

            let workerHost: string;
            try {
                workerHost = new URL(config.workerUrl).hostname;
            } catch {
                return { display: 'unknown' as const, reason: 'provider_not_configured' as const };
            }

            const sandboxId = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);
            if (!isOwnDesktopOrigin(workerHost, sandboxId, input.frameUrl)) {
                console.warn('[cloudflareGuacamole.confirmDisplay] refused a foreign origin', {
                    computerId: input.computerId,
                });
                return { display: 'unknown' as const, reason: 'not_own_origin' as const };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            // Same fallback as `previewUrl`'s implicit-hosting handshake: a
            // keyless local dev environment runs Neko's built-in default admin
            // password. The derived value is never returned or logged.
            const adminPassword = hmacSecret ? deriveNekoAdminValue(hmacSecret, sandboxId) : 'admin';

            const probe = await probeDesktopDisplayLongPoll(input.frameUrl, adminPassword);
            if (probe.display === 'live') {
                return { display: 'live' as const, watching: probe.watching, sessions: probe.sessions };
            }
            if (probe.display === 'blank') {
                return { display: 'blank' as const, sessions: probe.sessions };
            }
            return { display: 'unknown' as const, reason: probe.reason, status: probe.status };
        }),

    /** Health-check a computer's sandbox. */
    status: protectedProcedure
        .input(z.object({ computerId: z.string().uuid() }))
        .query(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return { ok: false as const, error: 'provider_not_configured', provider: 'cloudflare-guacamole' as const };
            }

            const sandboxName = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);
            const correlationId = newCorrelationId();
            const computer = { userId: ctx.user.id, computerId: input.computerId };
            const routed = await routeComputer(ctx.db, computer);
            if (routed.kind === 'aws-ec2') {
                // `guacamoleRunning` is the Cloudflare container's flag; an AWS computer
                // reports its lifecycle state instead (`starting`/`running`/`stopped`/...).
                const aws = awsStatusAnswer(await routed.provider.status({ correlationId }, computer));
                return { ...aws, sandboxName, correlationId, provider: 'cloudflare-guacamole' as const };
            }
            const status = await routed.provider.status({ correlationId }, computer);
            // The fence can land after dispatch. The legacy status adapter drops
            // non-2xx bodies, so re-read routing on conflict rather than guessing
            // that every 409 means migration. The new read repeats owner checks.
            if (!status.ok && (status.error === 'http_409' || status.error === 'migrating')) {
                const current = await routeComputer(ctx.db, computer);
                if (current.kind === 'aws-ec2') {
                    return { ...awsStatusAnswer(await current.provider.status({ correlationId }, computer)),
                        sandboxName, correlationId, provider: 'cloudflare-guacamole' as const };
                }
            }

            return { ...status, sandboxName, correlationId, provider: 'cloudflare-guacamole' as const };
        }),

    /**
     * Request teardown of a computer's sandbox. Fire-and-forget, except with `confirm`
     * (the shell's `POST /api/shell/stop`): an AWS stop is then waited for and reported
     * only once confirmed (`confirmAwsStop`).
     */
    terminate: protectedProcedure
        .input(z.object({ computerId: z.string().uuid(), confirm: z.boolean().optional() }))
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return { ok: false as const, error: 'provider_not_configured', provider: 'cloudflare-guacamole' as const };
            }

            const sandboxName = deriveGuacamoleSandboxId(ctx.user.id, input.computerId);
            const correlationId = newCorrelationId();
            const computer = { userId: ctx.user.id, computerId: input.computerId };
            const { kind, result } = await stopComputerForPolicy(ctx.db, computer, 'user_stop', {
                confirm: input.confirm, correlationId,
            });
            if (kind === 'cloudflare' && result.ok && result.terminated) await recordComputeMeter(() => getComputeMeter().stopped({
                ...computer, endedAt: new Date(), reason: 'user_stop',
            }));
            // Report what the Worker actually confirmed, not a hardcoded
            // success — `result.ok` is false for still_running/destroy_failed,
            // a rejected signature, or an unreachable Worker.
            return {
                ok: result.ok,
                terminated: result.terminated,
                outcome: result.outcome,
                error: result.error,
                sandboxName,
                correlationId,
                provider: 'cloudflare-guacamole' as const,
            };
        }),

    /**
     * Foreground an app inside the computer's X session.
     *
     * The one thing to notice about the input schema: `app` is
     * `z.enum(FOCUSABLE_APPS)` — the PRODUCT's enum, not the Worker's. See
     * `FOCUSABLE_APPS` in the provider for why they differ and why narrowing
     * belongs here. A client asking for anything else (including the Worker's
     * still-legal `'vscode'`) is rejected by zod as a 400 before a Worker call
     * is made, so the browser can never be handed a control that is guaranteed
     * to fail.
     *
     * Returns the outcome as a VALUE on a 200, like `terminate` above: a focus
     * switch that the container refused is a real answer the UI must render
     * honestly, not an exception for a client to retry.
     */
    focusApp: protectedProcedure
        .input(
            z.object({
                computerId: z.string().uuid(),
                app: z.enum(FOCUSABLE_APPS),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return { ok: false as const, error: 'provider_not_configured', provider: 'cloudflare-guacamole' as const };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            const target = await controlTarget(ctx.db, ctx.user.id, input.computerId);
            const correlationId = newCorrelationId();
            const result = await requestGuacamoleFocusApp(config, hmacSecret, target.sandboxName, input.app, correlationId, target.auth);

            return {
                ok: result.ok,
                app: input.app,
                error: result.error,
                correlationId,
                provider: 'cloudflare-guacamole' as const,
            };
        }),

    /**
     * Change the X screen mode of a LIVE desktop, so a window that has been
     * dragged, rotated or full-bleeded ends up streaming the shape it is
     * actually being shown in instead of a letterboxed 16:9 strip.
     *
     * Ownership is checked here, once, by `assertOwnedComputer`, and the
     * sandbox id is DERIVED from `(ctx.user.id, computerId)` — same rule as
     * every other procedure in this router.
     *
     * 🔴 SNAPPED HERE, and the caller is TOLD it was snapped. `snapScreenMode`
     * is the same function `previewUrl` uses, so boot-time and live sizing can
     * never disagree about which mode a given box maps to. The client compares
     * the returned `{width,height}` against what it asked for; a `source` of
     * `snapped` is a normal, expected answer, not an error.
     *
     * 🔴 A VALUE, never a throw, for every operational outcome — same contract
     * as `focusApp`/`terminate`. A thrown error is the one thing TanStack Query
     * retries, and `UNSUPPORTED` (the X server has a fixed framebuffer) is the
     * least retryable answer there is: it will be false forever on that
     * container, and a client that retried it would restart the capture
     * pipeline in a loop for nothing.
     */
    /**
     * Read the LIVE X screen without changing it.
     *
     * A `query`, not a `mutation`, because it changes nothing — and that is the
     * whole value. Until this existed the shell could only learn the desktop's
     * size by SETTING it, and a set restarts the capture pipeline, so the shell
     * simply never reconciled: after a troubleshoot restart (which resets the
     * container to 1920x1080) or on a warm container, its dedup dropped every
     * measurement against a belief that was already false, and the picture
     * stayed letterboxed to an aspect the stream did not have.
     *
     * Same ownership gate as `setScreen` — `assertOwnedComputer` — because a
     * screen size is still a fact about someone else's machine.
     */
    getScreen: protectedProcedure
        .input(z.object({ computerId: z.string().uuid() }))
        .query(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const correlationId = newCorrelationId();
            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    error: { code: 'NOT_FOUND' as const, message: 'provider_not_configured' },
                    correlationId,
                };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            const target = await controlTarget(ctx.db, ctx.user.id, input.computerId);
            const result = await readGuacamoleScreen(config, hmacSecret, target.sandboxName, correlationId, target.auth);

            if (!result.ok) {
                return {
                    ok: false as const,
                    error: { code: result.code, message: result.message },
                    correlationId,
                };
            }

            // `source: 'observed'` — deliberately NOT one of the setter's
            // `requested`/`snapped`. Nothing was requested, so neither word is
            // true here, and reusing one would let a caller believe an ask had
            // been honoured when no ask was made.
            return {
                ok: true as const,
                width: result.width,
                height: result.height,
                source: 'observed' as const,
                correlationId,
            };
        }),

    setScreen: protectedProcedure
        .input(
            z.object({
                computerId: z.string().uuid(),
                // 🔴 UNLIKE `previewUrl.screen`, these ARE strictly typed and a
                // malformed value IS a 400. The difference is what failure
                // costs: a bad measurement at boot must not stop a desktop
                // starting, but a bad measurement here has nothing to degrade
                // to — the desktop is already up and simply stays the size it
                // is. `.int()` is load-bearing: this value reaches an X server.
                width: z.number().int().min(64).max(16384),
                height: z.number().int().min(64).max(16384),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const correlationId = newCorrelationId();
            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    error: { code: 'NOT_FOUND' as const, message: 'provider_not_configured' },
                    correlationId,
                };
            }

            // 🔴 FIT, NOT SNAP. Snapping answered the window with the
            // nearest of twelve fixed shapes, which is where the letterbox
            // bands came from. The platform applies arbitrary sizes inside the
            // framebuffer (measured in a container), so the desktop can be the
            // window's own shape and there is nothing left to letterbox.
            // `snapScreenMode` remains the right answer for the BOOT ask.
            const target = fitScreenRequest(input.width, input.height);
            if (!target) {
                return {
                    ok: false as const,
                    error: { code: 'BAD_REQUEST' as const, message: 'unusable_screen_measurement' },
                    correlationId,
                };
            }

            const hmacSecret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '';
            const control = await controlTarget(ctx.db, ctx.user.id, input.computerId);
            const result = await requestGuacamoleScreen(
                config,
                hmacSecret,
                control.sandboxName,
                target.width,
                target.height,
                correlationId,
                control.auth,
            );

            if (!result.ok) {
                return {
                    ok: false as const,
                    error: { code: result.code, message: result.message },
                    correlationId,
                };
            }

            // 🔴 THE ANSWER IS THE READ-BACK, NOT THE ASK. `result.width/height`
            // come from `GET /api/room/screen` after the set, because neko's own
            // POST response echoes the REQUEST: measured, asking for `900x1600`
            // returns `{"width":900,"height":1600}` on a display that is
            // actually `896x1600`. Reporting the ask would tell the shell to
            // letterbox to an aspect the stream does not have.
            //
            // `verified: false` means the read-back did not answer, so
            // `requested` is downgraded to `snapped` — "we set it and could not
            // check" is not "you got what you asked for".
            const applied = describeAppliedScreen(
                { width: input.width, height: input.height },
                { width: result.width, height: result.height },
            );
            const source = result.verified ? applied.source : 'snapped';

            if (result.verified && (result.width !== target.width || result.height !== target.height)) {
                // The platform changed the size underneath us. Every mode in
                // the table is 8-aligned specifically so this cannot happen, so
                // if it does, the table and the platform have diverged.
                console.warn('[cloudflareGuacamole.setScreen] applied size differs from the mode set', {
                    correlationId,
                    computerId: input.computerId,
                    set: `${target.width}x${target.height}`,
                    applied: `${result.width}x${result.height}`,
                });
            }

            return {
                ok: true as const,
                width: result.width,
                height: result.height,
                // Exactly the two values the live-resize contract allows.
                source,
                correlationId,
            };
        }),

    /**
     * Record that a human is present at a computer's desktop — the
     * client-side heartbeat that lets the Worker's idle-container reaper tell
     * "someone is watching" from "a tab is merely still open". See
     * `shell/ezil/apps/desktop-window.js`'s heartbeat wiring for the caller
     * and `requestGuacamoleActivity`'s doc comment for why this NEVER touches
     * the container itself.
     *
     * Ownership is checked here, once, by `assertOwnedComputer` — same as
     * every other procedure in this router. Same "value not exception"
     * contract as `focusApp`/`terminate`: a rejected or disabled heartbeat is
     * a real, non-fatal answer the client silently swallows (see
     * `session.js#reportActivity`), never something to throw and retry — a
     * thrown error is what TanStack Query retries, and retrying a heartbeat
     * whose next beat is 60s away is a contradiction in terms.
     */
    reportActivity: protectedProcedure
        .input(
            z.object({
                computerId: z.string().uuid(),
                lastInputAgoMs: z.number().finite().nonnegative(),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);
            // A long, active session keeps its computer current (hourly at most).
            await stampOpened(ctx.db, ctx.user.id, input.computerId, { throttled: true });

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    error: 'provider_not_configured',
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const correlationId = newCorrelationId();
            const computer = { userId: ctx.user.id, computerId: input.computerId };
            const routed = await routeComputer(ctx.db, computer);
            await syncAiCredential({
                config, hmacSecret: process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim() ?? '',
                sandboxName: deriveGuacamoleSandboxId(ctx.user.id, input.computerId),
                userId: ctx.user.id, headers: ctx.headers, supabase: supabaseServerClient,
                includedModels: () => aiIncludedModelsFor(ctx.user.id),
                creditsPending: () => aiCreditsPendingFor(ctx.user.id),
            });
            const result = await routed.provider.activity({ correlationId }, computer, {
                lastInputAgoMs: input.lastInputAgoMs,
            });
            if (routed.kind === 'cloudflare' && result.ok) await recordComputeMeter(() => getComputeMeter().heartbeat({
                ...computer, at: new Date(),
            }));

            return {
                ok: result.ok,
                error: result.error,
                correlationId,
                provider: 'cloudflare-guacamole' as const,
            };
        }),

    /**
     * Restart the desktop stack inside the computer's LIVE container.
     *
     * Ownership is checked here, once, by `assertOwnedComputer` — exactly like
     * `terminate`/`focusApp`. The sandbox id is DERIVED from
     * `(ctx.user.id, computerId)`, never taken from the client, so a caller
     * cannot address someone else's container even if they guess its name.
     *
     * Returns the Worker's outcome as a VALUE on a 200, like `terminate` and
     * `focusApp`: a restart the container refused (`stop_timed_out`,
     * `unsupported_mode`) is a real answer the UI must render honestly, not an
     * exception. `errorCode` is what `shell/ezil/ui/Settings/tabs/troubleshoot.js`
     * renders through its `reasonCopy()` switch, so it is a stable, low-cardinality
     * string, not a raw message.
     */
    restartDesktop: protectedProcedure
        .input(z.object({ computerId: z.string().uuid(), requestId: z.string().uuid().optional() }))
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);

            const config = resolveCloudflareGuacamoleConfig();
            if (!config.isConfigured) {
                return {
                    ok: false as const,
                    errorCode: 'provider_not_configured',
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            const correlationId = input.requestId ?? newCorrelationId();
            const computer = { userId: ctx.user.id, computerId: input.computerId };
            const routed = await routeComputer(ctx.db, computer, { pinCloudflare: true }); // starts a sandbox: pin a no-row Cloudflare computer first
            // 🔴 Phase B (§5.3): the move's answer first, bare (this route logs no `aws-preview` line). Nothing restarts.
            if (routed.kind === 'aws-ec2' && routed.reverse) return { ...await reverseRouteAnswer(routed.provider, correlationId, computer), correlationId };
            const billingDeps = getBillingDeps();
            const gate = await gateComputerStart({ deps: billingDeps, ...computer, kind: routed.kind,
                instanceType: routed.kind === 'aws-ec2' ? routed.instanceType : null, now: billingDeps.now() });
            if (!gate.allowed) return {
                ok: false as const, error: `billing_${gate.reason}`, errorCode: `billing_${gate.reason}`,
                billingRefusal: gate.reason, provider: 'cloudflare-guacamole' as const,
            };
            if (routed.kind === 'aws-ec2') {
                const aws = await routed.provider.restart({ correlationId }, computer);
                // Round 3: the distinct `restart_<code>` from aws-restart.ts (`restart_unavailable` stays the catch-all).
                const errorCode = /^restart_(not_running|busy|budget_exhausted|host_unreachable|timeout|unavailable)$/.test(aws.outcome ?? '')
                    ? aws.outcome! : 'restart_unavailable';
                return aws.ok
                    ? { ok: true as const, outcome: 'restart_requested', correlationId, provider: 'cloudflare-guacamole' as const }
                    : { ok: false as const, errorCode, correlationId, provider: 'cloudflare-guacamole' as const };
            }
            const result = await routed.provider.restart({ correlationId }, computer);
            if (result.ok) {
                const metered = await recordComputeMeter(() => getComputeMeter().ready({
                    ...computer, size: 'free-cf', readyAt: new Date(), overheadSeconds: 0,
                }));
                if (metered === 'concurrent' && billingDeps.config.enforcementEnabled) {
                    await stopComputerForPolicy(ctx.db, computer, 'user_stop', { correlationId });
                    return { ok: false as const, error: 'billing_concurrent_limit', errorCode: 'billing_concurrent_limit',
                        billingRefusal: 'concurrent_limit' as const, provider: 'cloudflare-guacamole' as const };
                }
            }

            if (!result.ok) {
                return {
                    ok: false as const,
                    // The Worker's own discriminator when it answered at all.
                    // 🔴 Never `result.error` — that is free text that can carry
                    // a URL or a stack fragment, and this value is rendered.
                    //
                    // But `unknown` for everything else was too coarse, and it
                    // cost real debugging time in production: a Worker that
                    // answered HTTP 500 and a Worker that never answered at all
                    // produced the SAME code, so the one field the user and the
                    // logs share said nothing about which had happened. Both
                    // occurred within minutes of each other during one session
                    // — a 120s transport timeout, and a Cloudflare platform
                    // error ("Internal error while starting up Durable Object
                    // storage caused object to be reset") — and neither was
                    // distinguishable without going to the Vercel logs.
                    //
                    // `worker_error_500` still leaks no free text: it is a
                    // status code and a fixed prefix.
                    errorCode: result.outcome
                        ?? (result.status ? `worker_error_${result.status}` : 'no_response'),
                    correlationId,
                    provider: 'cloudflare-guacamole' as const,
                };
            }

            return {
                ok: true as const,
                outcome: result.outcome,
                wasRunning: result.wasRunning,
                correlationId,
                provider: 'cloudflare-guacamole' as const,
            };
        }),

    /**
     * RETRY-118: the owner's explicit "Try again" after `capacity_attempt_expired`. Resets ONLY the
     * stated expired capacity attempt of this owned computer, and only while it is the newest,
     * unreleased one with no placement and no active demand (capacity-demand.ts
     * `resetExpiredAttempt`). It never starts anything: the client reopens through the normal
     * boot afterwards. Ownership is checked here, once, like `restartDesktop`.
     * - `reset`: released; the reopen begins a fresh attempt.
     * - `already_reset` / `superseded`: nothing written; the client just reopens and rereads.
     * - `not_found`: unknown id, another computer's or owner's, or not expired; nothing written.
     */
    resetCapacityAttempt: protectedProcedure
        .input(z.object({ computerId: z.string().uuid(), attemptId: z.string().uuid() }))
        .mutation(async ({ ctx, input }) => {
            await assertOwnedComputer(ctx.db, ctx.user.id, input.computerId);
            const outcome = await resetCapacityAttempt(ctx.db as unknown as Parameters<typeof resetCapacityAttempt>[0],
                { computerId: input.computerId, ownerUserId: ctx.user.id, attemptId: input.attemptId });
            return { ok: outcome !== 'not_found', outcome, provider: 'cloudflare-guacamole' as const };
        }),

    /**
     * The Files app's ONE server seam (issue #455). Every
     * `/api/shell/files/<op>` route calls this with the page's own small body.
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
    files: protectedProcedure
        .input(z.object({ op: z.enum(FILES_OPS), body: z.record(z.unknown()) }))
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
                target, computer, input.op, input.body, { signal });
        }),
});
