import { TRPCError } from '@trpc/server';

import type { AutomaticImageUpdateWait } from '@/server/lib/compute/aws-auto-update-progress';
import { ImageJobConflictError, type PlacementDb } from '@/server/lib/compute/placement';
import { shellJson } from '@/server/shell/http';

/**
 * The automatic AWS image update joined by an owner's open (Code mint, desktop open). It only advances the existing guarded engine (`advanceStagingImageUpdate`:
 * staging, opt-in, cohort, admission, owner and plan checks, one deterministic job per source epoch).
 * `allowStart` may reserve a new job for a STOPPED computer; without it an open only joins the job in
 * flight. Null means no update is offered or it cannot safely advance: the caller keeps its own answer.
 * `firstParty`: the owner's own first-party open (`isStageFirstPartyOpen`), the only ask a staging owner update permit
 * (aws-owner-update-permit.ts) can lift the operations pause for.
 */
export async function advanceOpenImageUpdate(db: PlacementDb, computerId: string, ownerUserId: string,
    allowStart: boolean, firstParty = false): Promise<AutomaticImageUpdateWait | null> {
    if (process.env.EZIL_AWS_AUTO_REBASE !== '1') return null;
    try {
        const { advanceStagingImageUpdate } = await import('@/server/lib/compute/aws-auto-update');
        return await advanceStagingImageUpdate(db, computerId, ownerUserId, allowStart, firstParty);
    } catch {
        // Preserve the existing refusal when a request cannot safely advance an update.
        return null;
    }
}

/** The bounded AWS wake answer the shell's open loops already re-ask on, with any proved update milestone. */
export function imageUpdatePending({ milestone }: AutomaticImageUpdateWait): Response {
    return shellJson({ ok: false, error: 'computer_updating', errorCode: 'sandbox_starting',
        retryable: true, provider: 'cloudflare-guacamole', computeProvider: 'aws-ec2', computeUpdating: true, computeLaunching: true,
        ...(milestone ? { computeUpdatePercent: milestone.percent, computeUpdateStage: milestone.stage } : {}) });
}

/**
 * An owner open (`intent: 'open'`, never a warm) refused for its old lower (`computer_rebase_required`, aws-ec2.ts
 * before any lease) starts the update. Null keeps the open's own answer unchanged.
 */
export async function imageUpdateForOpenAnswer(db: PlacementDb, computerId: string, ownerUserId: string,
    intent: unknown, answer: unknown, firstParty = false): Promise<Response | null> {
    if (intent !== 'open' || process.env.EZIL_AWS_AUTO_REBASE !== '1') return null;
    const refused = answer as { ok?: unknown; errorCode?: unknown } | null;
    if (refused?.ok !== false || refused.errorCode !== 'computer_rebase_required') return null;
    const update = await advanceOpenImageUpdate(db, computerId, ownerUserId, true, firstParty);
    return update ? imageUpdatePending(update) : null;
}

/** The placement fence an owner open meets while a job holds the computer (tRPC wraps it): join that job, never start one. */
export async function imageUpdateForOpenError(db: PlacementDb, computerId: string, ownerUserId: string,
    intent: unknown, error: unknown, firstParty = false): Promise<Response | null> {
    const cause = error instanceof TRPCError ? error.cause : error;
    if (intent !== 'open' || !(cause instanceof ImageJobConflictError)) return null;
    const update = await advanceOpenImageUpdate(db, computerId, ownerUserId, false, firstParty);
    return update ? imageUpdatePending(update) : null;
}
