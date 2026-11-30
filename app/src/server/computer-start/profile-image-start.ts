import { sql } from 'drizzle-orm';

import { computerStartDigest, EDITOR_ADMISSION_PENDING, PROFILE_IMAGE_JOB_PREFIX, startControlView, type StartRow } from '@/server/agent-session/control-store';
import type { SessionDb } from '@/server/agent-session/store';
import type { db as database } from '@/server/db';
import { readAwsEnrollUrl } from '@/server/lib/compute/aws-config';
import { advanceStagingImageJob } from '@/server/lib/compute/aws-auto-update';
import type { PlacementDb } from '@/server/lib/compute/placement';
import { PRESENTER_ISSUER } from '@/server/universe-profile/presenter';

export interface ProfileStartControl {
    id: string;
    computerId: string;
    userId: string;
}

/** Only a signed first-party start can bind this durable control to a server-chosen automatic AWS job.
 * Recovery uses the identical owner, source generation/epoch and target AMI. The ordinary rebase engine
 * fences concurrent work, verifies the snapshot before launch and verifies desktop health before success. */
export async function advanceProfileImageStart(db: SessionDb, control: ProfileStartControl,
    allowStart: boolean, expectedJobId?: string): Promise<StartRow | null> {
    let boundJob = expectedJobId;
    const { id, computerId, userId } = control;
    const owner = sql`op.id = ${id}::uuid AND op.computer_id = ${computerId}::uuid AND op.user_id = ${userId}::uuid
        AND op.client_id = ${PRESENTER_ISSUER} AND op.proc = 'computer.start' AND op.kind = 'start' AND op.status = 'starting'
        AND EXISTS (SELECT 1 FROM public.ezil_computers c WHERE c.id = op.computer_id AND c.user_id = op.user_id AND c.deleted_at IS NULL)`;
    const [operation] = Array.from(await db.execute(sql`SELECT op.input_digest, op.reason
        FROM public.ezil_control_operations op WHERE ${owner}`));
    if (!operation) return null;
    const forEditor = operation.input_digest === computerStartDigest(computerId, true);
    if (!forEditor && operation.input_digest !== computerStartDigest(computerId)) return null;
    const beforeBinding = sql`(op.reason IS NULL OR (${forEditor} AND op.reason = ${EDITOR_ADMISSION_PENDING}))`;
    const result = await advanceStagingImageJob(db as unknown as PlacementDb, computerId, userId, allowStart, {
        expectedJobId,
        bindJob: async jobId => {
            const marker = PROFILE_IMAGE_JOB_PREFIX + jobId;
            const bound = await db.execute(sql`/* start:bind-image-job */ UPDATE public.ezil_control_operations op
                SET reason = ${marker}, updated_at = clock_timestamp()
                WHERE ${owner} AND (${beforeBinding} OR op.reason = ${marker}) RETURNING id`);
            if (bound.length !== 1) throw new Error('profile_image_control_changed');
            boundJob = jobId;
        },
    });
    const body = result?.body;
    // These are proven preflight refusals. Recording the actual reason distinguishes missing source evidence
    // from a running migration. In particular a NULL lower needs a measured snapshot clone.
    const preflightRefused = !boundJob && allowStart && body?.failureCode
        && ['source_digest_unknown', 'unsupported_predecessor', 'release_mismatch', 'source_identity_mismatch'].includes(body.failureCode);
    if (!boundJob && !preflightRefused) return null;
    const marker = boundJob ? PROFILE_IMAGE_JOB_PREFIX + boundJob : null;
    const completed = Boolean(boundJob) && body?.jobId === boundJob && body?.phase === 'succeeded' && body.eligible;
    const terminal = preflightRefused || body?.phase === 'failed' || body?.phase === 'cancelled' || body?.phase === 'recovered'
        || body?.failureCode === 'source_identity_mismatch' || result?.status === 403;
    let status = completed ? 'running' : terminal ? 'failed' : 'starting';
    let reason = completed ? null : terminal ? body?.failureCode ?? 'computer_update_failed' : marker;
    if (completed && forEditor) {
        // Reconstruct authority from the stored signed request. A new process revalidates the default owner and
        // obtains its receipt against the current live tunnel epoch. Until then keep the exact image job bound.
        const { admitProfileEditor } = await import('@/server/universe-profile/editor-admission');
        const admission = await admitProfileEditor(db as unknown as typeof database, userId, computerId, 'aws-ec2', { forEditor: true });
        if (!admission.allowed) reason = admission.reason;
        else if (!admission.afterRunning) reason = 'editor_admission_unavailable';
        else {
            const grant = await admission.afterRunning();
            if (grant.state === 'pending') { status = 'starting'; reason = marker; }
            if (grant.state === 'refused') reason = grant.reason;
        }
    }
    const rows = await db.execute(sql`/* start:settle-image-job */ UPDATE public.ezil_control_operations op
        SET status = ${status}, reason = ${reason}, updated_at = clock_timestamp()
        WHERE ${owner} AND (${boundJob ? sql`op.reason = ${marker}` : beforeBinding}) RETURNING id, computer_id, status, updated_at, reason`);
    if (rows.length === 1) return startControlView(rows[0]!);
    // A concurrent tick may have sealed this very control. Read its committed verdict.
    const saved = await db.execute(sql`SELECT id, computer_id, status, updated_at, reason FROM public.ezil_control_operations
        WHERE id = ${id}::uuid AND computer_id = ${computerId}::uuid AND user_id = ${userId}::uuid AND client_id = ${PRESENTER_ISSUER}`);
    return saved.length === 1 ? startControlView(saved[0]!) : null;
}

/** Continue accepted Profile Builder updates even after the mobile tab disappears. Never discovers candidates
 * from the fleet. Only controls already bound by an authorized owner start can advance an existing job. */
export async function reconcileProfileImageStarts(db: SessionDb): Promise<void> {
    if (readAwsEnrollUrl(process.env) !== 'https://os-staging.ezil.work/api/compute/aws/enroll') return;
    const rows = await db.execute(sql`/* start:pending-image-jobs */ SELECT op.id, op.user_id, op.computer_id, op.reason
        FROM public.ezil_control_operations op JOIN public.ezil_computers c ON c.id = op.computer_id
            AND c.user_id = op.user_id AND c.deleted_at IS NULL
        WHERE op.client_id = ${PRESENTER_ISSUER} AND op.proc = 'computer.start' AND op.kind = 'start' AND op.status = 'starting'
          AND starts_with(op.reason, ${PROFILE_IMAGE_JOB_PREFIX})
        ORDER BY op.updated_at, op.id LIMIT 3`);
    await Promise.all(Array.from(rows, async row => {
        const jobId = String(row.reason).slice(PROFILE_IMAGE_JOB_PREFIX.length);
        try {
            await advanceProfileImageStart(db, { id: String(row.id), userId: String(row.user_id), computerId: String(row.computer_id) }, true, jobId);
        } catch {
            console.warn('[computer.start] profile image update will be reconciled again');
        }
    }));
}
