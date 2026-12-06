import { getBillingDeps } from '@/server/billing/deps';
import { billingV2EntitlementReader, gateComputerStart } from '@/server/billing/v2/compute-access';
import { billingComputeMeter } from '@/server/billing/v2/compute-meter';
import { automaticImageUpdateWait, type AutomaticImageUpdateWait } from './aws-auto-update-progress';
import { sharedAwsSdkCollaborators } from './aws-clients';
import { automaticImageUpdateCohortIncludes, instanceTypeForTier, readAwsAdmissionConfig, readAwsEnrollUrl } from './aws-config';
import { ownerUpdatePermitNames } from './aws-owner-update-permit';
import { imageDesktopHealthy } from './aws-rebase-health';
import { handleImageRebase, isAutomaticImageJob, type ImageRebaseDeps, type ImageRebaseResponse } from './aws-rebase-orchestrator';
import { createImageJobStore, isTerminalImageJob } from './aws-rebase-store';
import type { PlacementDb } from './placement';
import { plusPlanIds, resolveEntitlement, tierForEntitlement } from './tier';

const isStaging = () => readAwsEnrollUrl(process.env) === 'https://os-staging.ezil.work/api/compute/aws/enroll';

/**
 * The one rollout classification for automatic image updates, read once per decision so the engine's dispatch gate and
 * Settings' status can never drift apart:
 * - `not_offered`: not staging, not opted in (`EZIL_AWS_AUTO_REBASE`), this computer outside the cohort, or no valid
 *   enabled admission config (`aws_disabled`, or `aws_config_invalid`: malformed config is never a known pause);
 * - `paused`: all of the above hold and the admission config is valid and enabled, with its explicit kill switch on
 *   (staging pauses admission between maintenance windows). It says nothing about the computer's release or plan,
 *   which are checked later;
 * - `offered`: all of the above and admission open; or, with the pause on, `firstPartyOwner` (set only for the owner's
 *   own first-party Settings or Code request) is named, with this computer, by a live owner update permit
 *   (aws-owner-update-permit.ts). The permit's allocation, lower and target are re-proved under the store's lock.
 */
export type AutomaticImageUpdateRollout = 'offered' | 'paused' | 'not_offered';
export function automaticImageUpdateRollout(computerId: string, firstPartyOwner?: string): AutomaticImageUpdateRollout {
    const env = process.env;
    if (!isStaging() || env.EZIL_AWS_AUTO_REBASE !== '1' || !automaticImageUpdateCohortIncludes(computerId, env)) return 'not_offered';
    const admission = readAwsAdmissionConfig(env);
    if (!admission.enabled) return 'not_offered';
    if (!admission.killSwitch) return 'offered';
    return firstPartyOwner !== undefined && ownerUpdatePermitNames(env, computerId, firstPartyOwner, new Date()) ? 'offered' : 'paused';
}

/** The one rollout gate for automatic image updates: staging, opted in, this computer in the cohort, admission open. */
export function automaticImageUpdateOffered(computerId: string, firstPartyOwner?: string): boolean {
    return automaticImageUpdateRollout(computerId, firstPartyOwner) === 'offered';
}

/**
 * The plan rule an automatic update boots under (the engine's `canBoot`): a settled paid entitlement whose tier's
 * machine type is the computer's own (an update keeps the machine type), and the billing start gate. Read only.
 * `freshStart` (Settings' update preflight only) decides the next start even while a session still runs, so a Stop is
 * never advised for a computer that could not boot again. The engine's own `canBoot` keeps the default: it runs after a
 * real Stop has closed the epoch, so both answer alike there, and the Code-open path stays exactly as it was.
 */
export async function automaticImageUpdatePlanAllows(computerId: string, ownerUserId: string, instanceType: string | null,
    options: { freshStart?: true } = {}): Promise<boolean> {
    const deps = getBillingDeps();
    const entitlement = await resolveEntitlement(ownerUserId, billingV2EntitlementReader(() => deps));
    const tier = tierForEntitlement(entitlement, plusPlanIds(process.env));
    // Image updates retain the machine type. Regular starts can resize to the newly entitled tier.
    if (entitlement?.grantPending || tier === 'free' || instanceType !== instanceTypeForTier(tier)) return false;
    return (await gateComputerStart({ deps, computerId, userId: ownerUserId,
        kind: 'aws-ec2', instanceType, now: deps.now(), ...(options.freshStart ? { freshStart: true as const } : {}) })).allowed;
}

function dependencies(db: PlacementDb): ImageRebaseDeps | null {
    const env = process.env;
    const { starter, executions, describer } = sharedAwsSdkCollaborators(env);
    if (!starter || !executions || !describer?.describeSnapshot) return null;
    return {
        store: createImageJobStore(db, env), env, starter, executions, now: () => new Date(), meter: billingComputeMeter(),
        describer: { describeSnapshot: describer.describeSnapshot.bind(describer), describeVolume: describer.describeVolume.bind(describer),
            describeForEnrollment: describer.describeForEnrollment.bind(describer) },
        desktopHealthy: p => imageDesktopHealthy(p, env),
    };
}

/** Verification can finish already dispatched jobs even after automatic starts are disabled. */
export async function verifyLaunchedStagingImageUpdates(db: PlacementDb) {
    if (!isStaging()) return;
    const deps = dependencies(db);
    if (!deps) return;
    const jobs = (await deps.store.launchedForVerification()).filter(isAutomaticImageJob).slice(0, 3);
    await Promise.all(jobs.map(async job => {
        const result = await handleImageRebase(deps, { schemaVersion: 1, operation: 'verify',
            computerId: job.computerId, jobId: job.jobId });
        if (result.body.failureCode && result.body.failureCode !== 'desktop_unhealthy')
            console.warn('[aws-auto-update] background verification', { phase: result.body.phase, reason: result.body.failureCode });
    }));
}

/** `firstParty`: the owner's own first-party request (computed by the route from the request itself, never its body). */
export async function advanceStagingImageUpdate(db: PlacementDb, computerId: string, ownerUserId: string,
    allowStart: boolean, firstParty = false): Promise<AutomaticImageUpdateWait | null> {
    const result = await advanceStagingImageJob(db, computerId, ownerUserId, allowStart, undefined, firstParty);
    return result ? automaticImageUpdateWait(result) : null;
}

export async function advanceStagingImageJob(db: PlacementDb, computerId: string, ownerUserId: string, allowStart: boolean,
    tracking?: { expectedJobId?: string; bindJob?: (jobId: string) => Promise<void> }, firstParty = false): Promise<ImageRebaseResponse | null> {
    const env = process.env;
    if (!isStaging()) return null;
    if (!automaticImageUpdateOffered(computerId, firstParty ? ownerUserId : undefined)) {
        // A rollout change cannot authorize a dispatch. A bound control can still report the truth about its
        // own previously launched computer, including a terminal verification by the existing minute sweep.
        if (!tracking?.expectedJobId) return null;
        const job = await createImageJobStore(db, env).read(tracking.expectedJobId);
        const belongs = job && job.computerId === computerId && job.ownerUserId === ownerUserId && isAutomaticImageJob(job);
        const terminal = belongs && (isTerminalImageJob(job.phase) || job.phase === 'failed');
        const willVerify = belongs && job.launchDocument && !job.recoveryDocument;
        return { status: terminal ? 200 : willVerify ? 202 : 403, body: {
            schemaVersion: 1, computerId, jobId: belongs ? job.jobId : null, phase: belongs ? job.phase : null,
            eligible: Boolean(terminal && job.phase === 'succeeded'),
            failureCode: terminal ? job.failureCode : willVerify ? null : 'operator_required',
        } };
    }
    const engine = dependencies(db);
    if (!engine) return null;
    const result = await handleImageRebase(engine, { schemaVersion: 1, operation: 'prepare', computerId, jobId: null }, {
        ownerUserId, allowStart, ...tracking,
        canBoot: p => automaticImageUpdatePlanAllows(computerId, ownerUserId, p.instanceType),
    });
    const { body } = result;
    if (body.failureCode && body.failureCode !== 'desktop_unhealthy') {
        console.warn('[aws-auto-update] owner open', { phase: body.phase, reason: body.failureCode });
        if (allowStart && body.jobId === null && body.failureCode === 'image_job_conflict')
            return advanceStagingImageJob(db, computerId, ownerUserId, false, tracking, firstParty);
    }
    return result;
}
