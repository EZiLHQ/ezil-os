/**
 * `computer.start` for the EZiL MCP (proposals/session-controls.md): a normal start of one of the person's own
 * computers, with a durable idempotent row (app/drizzle/hardening/0024_control_operations.sql).
 *
 * It is the open path (`cloudflareGuacamole.previewUrl`) without the open: it never changes plan, size or billing,
 * never stamps `last_opened_at`, never starts a reverse move, and never returns a desktop or preview URL (an AWS start still primes the pool relay exchange, as an open does).
 * The order is the point:
 *
 *   1. owner-scoped replay or insert of the row as `starting` (another person's computer is NOT_FOUND, and a
 *      retry under the same key returns this row and boots nothing);
 *   2. routing WITHOUT pinning a placement, then the billing/allowance gate. A refusal is recorded as
 *      `refused_allowance` and returns: nothing was pinned, synced, booted or metered (a moving computer likewise);
 *   3. only after the gate admits it: pin, boot (and meter, as every open does). The pin itself writes, so a pin that
 *      lands on another route than the admitted one (`route_changed`) is refused AFTER it was pinned, and before any boot.
 *
 * The heavy collaborators (routing, billing gate, providers, meter) are a `StartPort` so this order can be proven on
 * its own; `./port.ts` wires the real ones. A failure BEFORE the boot is recorded `failed` (nothing started). A throw
 * DURING the boot leaves an admitted CF row available for recovery. The existing minute sweep observes readiness
 * without waking the computer again. A retry with the same key always reads the same operation.
 */
import { randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';

import { sql } from 'drizzle-orm';
import { after } from 'next/server';

import {
    CLOUDFLARE_WAKE_DISPATCHED, computerStartDigest, EDITOR_ADMISSION_PENDING, insertControl, ownsComputer, PROCEDURE_OF, pruneControlSometimes, replayControl, startControlView,
    type ControlCaller, type StartRow, type StartStatus,
} from '@/server/agent-session/control-store';
import { SessionStoreError, type SessionDb, type SqlExecutor } from '@/server/agent-session/store';
import { ImageJobConflictError } from '@/server/lib/compute/placement';

export interface StartRoute {
    kind: 'cloudflare' | 'aws-ec2';
    instanceType: string | null;
    /** The computer is held by a reverse move: an open starts it; a start must not. */
    moving: boolean;
}

export type BootOutcome = { state: 'running' } | { state: 'starting' } | { state: 'failed'; reason: string };
/** An AWS grant binds the live tunnel epoch, so it is asked for only after the boot answers running. */
export type EditorRunningAdmission = { state: 'admitted' } | { state: 'pending' } | { state: 'refused'; reason: string };
export type ProfileEditorAdmission = {
    allowed: true; generation?: 0 | 1; reason?: 'aws_static_editor_targets_only';
    /** AWS only. Until it admits, the row reads `starting` + `editor_admission_pending`, never admitted. */
    afterRunning?: () => Promise<EditorRunningAdmission>;
/** `pending`: nothing was booted, and a later explicit start (a new key) may be admitted. Inert: no sweep reads it. */
} | { allowed: false; reason: string; pending?: true };
/** `forEditor`: the verified presenter's signed, explicit private workbench request. Never read from a wire input. */
export type PrepareProfileEditor = (computerId: string, provider: StartRoute['kind'], request: { forEditor: boolean }) => Promise<ProfileEditorAdmission>;
export type GateOutcome = { allowed: true } | { allowed: false; reason: string };

export interface StartPort {
    /** Routing. `pin: false` writes nothing (no placement is pinned); `pin: true` is the boot's own routing. */
    route(pin: boolean): Promise<StartRoute>;
    /** The billing/allowance gate for this route, exactly as an open applies it. */
    gate(route: StartRoute): Promise<GateOutcome>;
    /** Ensure the computer is running, and meter it when it is ready. Never returns a URL. */
    boot(route: StartRoute, profileEditorGeneration?: 0 | 1): Promise<BootOutcome>;
    /** Meter the original CF wake only after the durable operation's observation claim is acquired. */
    recordReady?(): Promise<BootOutcome>;
}

export { EDITOR_ADMISSION_PENDING, type StartRow } from '@/server/agent-session/control-store';

const CODE = /^[a-z0-9_]{1,64}$/;
const codeOf = (value: string, fallback: string) => (CODE.test(value) ? value : fallback);

/** Only a row still `starting` can be finished; a final row is never overwritten. */
async function finish(db: SqlExecutor, id: string, status: StartStatus, reason: string | null): Promise<StartRow> {
    const rows = await db.execute(sql`/* start:finish */
        UPDATE public.ezil_control_operations SET status = ${status}, reason = ${reason}, updated_at = clock_timestamp()
        WHERE id = ${id}::uuid AND status = 'starting'
        RETURNING id, computer_id, status, updated_at, reason`);
    if (rows.length === 1) return startControlView(rows[0]!);
    return readStart(db, id);
}

async function readStart(db: SqlExecutor, id: string): Promise<StartRow> {
    const current = await db.execute(sql`/* start:read */
        SELECT id, computer_id, status, updated_at, reason FROM public.ezil_control_operations WHERE id = ${id}::uuid`);
    if (current.length !== 1) throw new Error('computer.start: control row no longer exists');
    return startControlView(current[0]!);
}

export async function startComputer(db: SessionDb, port: StartPort, caller: ControlCaller,
    input: { computerId: string; idempotencyKey: string; forEditor?: true }, prepareProfileEditor?: PrepareProfileEditor): Promise<StartRow> {
    // Only the presenter's admission can honor an editor request: without it the flag is refused, never dropped.
    if (input.forEditor === true && !prepareProfileEditor) throw new SessionStoreError('BAD_REQUEST');
    // The explicit request is part of what the key promises (same key, other flag: CONFLICT). A plain start keeps its digest.
    const inputDigest = computerStartDigest(input.computerId, input.forEditor);
    const recorded = await db.transaction(async (tx) => {
        const replay = await replayControl(tx, caller, PROCEDURE_OF.start, input.idempotencyKey, inputDigest);
        if (replay) return { created: false, row: replay };
        if (!await ownsComputer(tx, caller.userId, input.computerId)) throw new SessionStoreError('NOT_FOUND');
        return insertControl(tx, caller, {
            proc: PROCEDURE_OF.start, key: input.idempotencyKey, inputDigest, kind: 'start', computerId: input.computerId,
            sessionId: null, status: 'starting', reason: null, requested: { model: null, effort: null },
        });
    });
    await pruneControlSometimes(db);
    // A retry (or the loser of a race) shows the recorded row and starts nothing.
    if (!recorded.created) return startControlView(recorded.row);
    const id = String(recorded.row.id);

    const advanceUpdate = async (allowStart: boolean) => {
        if (!prepareProfileEditor || process.env.EZIL_AWS_AUTO_REBASE !== '1') return null;
        const { advanceProfileImageStart } = await import('./profile-image-start');
        return advanceProfileImageStart(db, { id, userId: caller.userId, computerId: input.computerId }, allowStart);
    };
    let pinned: StartRoute;
    let editorReason: string | null = null;
    let editorGeneration: 0 | 1 | undefined;
    let afterRunning: (() => Promise<EditorRunningAdmission>) | undefined;
    try {
        const route = await port.route(false);
        if (route.moving) return await finish(db, id, 'failed', 'computer_move_in_progress');
        const gate = await port.gate(route);
        if (!gate.allowed) return await finish(db, id, 'refused_allowance', codeOf(`billing_${gate.reason}`, 'billing_refused'));
        // Admitted: only now may a placement be pinned for this computer. Pinning reads again under the computer lock
        // and may land elsewhere (a demand hold or a committed migration); the gate admitted `route`, so booting
        // anything else would start a computer the allowance never rated.
        pinned = await port.route(true);
        if (pinned.kind !== route.kind || pinned.instanceType !== route.instanceType || pinned.moving) {
            return await finish(db, id, 'failed', 'route_changed');
        }
        if (prepareProfileEditor) {
            const editor = await prepareProfileEditor(input.computerId, pinned.kind, { forEditor: input.forEditor === true });
            if (!editor.allowed) return await finish(db, id, editor.pending ? 'starting' : 'failed', codeOf(editor.reason, 'editor_admission_unavailable'));
            editorReason = editor.reason ?? null;
            editorGeneration = editor.generation;
            afterRunning = editor.afterRunning;
        }
    } catch (error) {
        if (error instanceof ImageJobConflictError) {
            const update = await advanceUpdate(false);
            if (update) return update;
        }
        // Nothing was booted yet. Record it, and answer it as a value (the caller's retry would only repeat it).
        console.error('[computer.start] refused before boot', { computerId: input.computerId, error: error instanceof Error ? error.name : 'error' });
        return await finish(db, id, 'failed', 'start_error');
    }
    if (pinned.kind === 'cloudflare') {
        // The accepted row precedes the single provider dispatch. If this process disappears, the sweep only
        // observes the admitted computer. A same-key retry never initiates another wake.
        const accepted = await finish(db, id, 'starting', CLOUDFLARE_WAKE_DISPATCHED);
        const completion = port.boot(pinned, editorGeneration).then(outcome => settleCloudflareStart(db, id, () =>
            outcome.state === 'running' && port.recordReady ? port.recordReady() : Promise.resolve(outcome)));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const early = await Promise.race([
                completion,
                new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2_000); }),
            ]);
            if (early) return early;
            // Next ties the same in-flight call to this request's lifetime. The persisted row and scheduled
            // non-waking observer are sufficient when the connection closes or the process is replaced.
            const tracked = completion.catch(() => {});
            try { after(tracked); } catch { /* A direct tRPC caller has no Next request context. */ }
            return accepted;
        } finally {
            clearTimeout(timer);
        }
    }
    // A lost process leaves an editor start pending, never readable as admitted.
    if (afterRunning) await finish(db, id, 'starting', EDITOR_ADMISSION_PENDING);
    let booted: BootOutcome;
    try {
        booted = await port.boot(pinned);
    } catch (error) {
        if (error instanceof ImageJobConflictError) {
            const update = await advanceUpdate(false);
            if (update) return update;
        }
        throw error;
    }
    if (booted.state === 'failed' && booted.reason === 'computer_rebase_required') {
        const update = await advanceUpdate(true);
        if (update) return update;
    }
    if (booted.state === 'running') {
        if (!afterRunning) return finish(db, id, 'running', editorReason);
        // The computer runs either way; only the explicit request's own answer says whether its editor was admitted.
        const editor = await afterRunning().catch((): EditorRunningAdmission => ({ state: 'refused', reason: 'editor_admission_unavailable' }));
        if (editor.state === 'pending') return finish(db, id, 'starting', EDITOR_ADMISSION_PENDING);
        return finish(db, id, 'running', editor.state === 'admitted' ? null : codeOf(editor.reason, 'editor_admission_unavailable'));
    }
    if (booted.state === 'starting') return finish(db, id, 'starting', afterRunning ? EDITOR_ADMISSION_PENDING : editorReason);
    return finish(db, id, 'failed', codeOf(booted.reason, 'start_failed'));
}

type Computer = { userId: string; computerId: string };
type ObserveStart = (computer: Computer) => Promise<BootOutcome>;

/** Fence the ready-time observation with the control row's existing attempt fields. No connection is held
 * across a Worker or billing call. A replaced process relinquishes the claim when its bounded lease expires. */
async function settleCloudflareStart(db: SessionDb, id: string, observe: ObserveStart, recovering = false): Promise<StartRow> {
    const attempt = randomUUID();
    const rows = await db.execute(sql`/* start:claim-observation */
        UPDATE public.ezil_control_operations op SET attempt_id = ${attempt}::uuid, not_before = clock_timestamp() + interval '60 seconds'
        WHERE op.id = ${id}::uuid AND op.kind = 'start' AND op.status = 'starting' AND op.reason = ${CLOUDFLARE_WAKE_DISPATCHED}
            AND (op.not_before IS NULL OR op.not_before <= clock_timestamp())
            AND EXISTS (SELECT 1 FROM public.ezil_computers c WHERE c.id = op.computer_id
                AND c.user_id = op.user_id AND c.deleted_at IS NULL)
        RETURNING user_id, computer_id, created_at < clock_timestamp() - interval '5 minutes' AS past_deadline`);
    if (rows.length !== 1) return readStart(db, id);
    const row = rows[0]!;
    const outcome: BootOutcome = recovering && row.past_deadline
        ? { state: 'failed', reason: 'readiness_unconfirmed' }
        : await observe({ userId: String(row.user_id), computerId: String(row.computer_id) });
    const reason = outcome.state === 'starting' ? CLOUDFLARE_WAKE_DISPATCHED
        : outcome.state === 'failed' ? codeOf(outcome.reason, 'start_failed') : null;
    const saved = await db.execute(sql`/* start:finish-observation */
        UPDATE public.ezil_control_operations op SET status = ${outcome.state}, reason = ${reason}, updated_at = clock_timestamp(),
            attempt_id = NULL, not_before = NULL
        WHERE op.id = ${id}::uuid AND op.status = 'starting' AND op.attempt_id = ${attempt}::uuid
            AND EXISTS (SELECT 1 FROM public.ezil_computers c WHERE c.id = op.computer_id AND c.user_id = op.user_id AND c.deleted_at IS NULL)
        RETURNING id, computer_id, status, updated_at, reason`);
    return saved.length === 1 ? startControlView(saved[0]!) : readStart(db, id);
}

/** Existing minute sweep: inspect only explicit CF wake admissions. Never re-dispatch a start, including after a crash. */
export async function reconcileColdStarts(db: SessionDb, observe: ObserveStart): Promise<void> {
    const due = await db.execute(sql`/* start:due */
        SELECT op.id FROM public.ezil_control_operations op JOIN public.ezil_computers c
            ON c.id = op.computer_id AND c.user_id = op.user_id AND c.deleted_at IS NULL
        WHERE op.proc = ${PROCEDURE_OF.start} AND op.kind = 'start' AND op.status = 'starting'
            AND op.reason = ${CLOUDFLARE_WAKE_DISPATCHED} AND (op.not_before IS NULL OR op.not_before <= clock_timestamp())
            AND op.updated_at <= clock_timestamp() - interval '15 seconds'
        ORDER BY op.updated_at, op.id LIMIT 8`);
    await Promise.all(Array.from(due, async row => {
        try { await settleCloudflareStart(db, String(row.id), observe, true); }
        catch { console.warn('[computer.start] readiness observation unavailable', { operationId: row.id }); }
    }));
}
