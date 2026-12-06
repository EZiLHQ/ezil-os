import { TRPCError } from '@trpc/server';

import { automaticImageUpdateWait, imageUpdateMilestone } from './aws-auto-update-progress';
import { isPlacementReadEnabled, readAwsAdmissionConfig } from './aws-config';
import { ownerUpdatePermitBindsPlacement } from './aws-owner-update-permit';
import { LIFECYCLE_DEPLOYMENTS_ENV, readLifecycleDeployments } from './aws-intent';
import { parseRebaseJson } from './aws-rebase-json';
import type { ImageRebaseResponse } from './aws-rebase-orchestrator';
import { rebaseReleaseCandidates, resolveRebaseReleases } from './aws-rebase-release';
import type { ImageJob, ImageJobPhase } from './aws-rebase-store';
import {
    ImageJobConflictError, PlacementOwnerError, readPlacement, readPlacementProvider, readRecordedLowerDigest, type Placement, type PlacementDb,
} from './placement';
import { readComputerMeta, resolveTransition, TRANSITION_IN_FLIGHT } from './progress';

/**
 * Settings' "Computer update" status and request for one owned computer (`/api/shell/computer-update`).
 *
 * It never adds an image path of its own: a request only advances the guarded automatic engine the owner opens
 * use (`advanceStagingImageJob`: staging, opt-in, cohort, admission, owner, plan, one deterministic job per source
 * epoch and target). A status read never dispatches: an in-flight job is read from the job store only.
 *
 * `available` is FAIL-CLOSED: it is answered only after one read-only preflight (`updateBlocker`) found the
 * update offered, the computer idle, its release a supported predecessor and its plan eligible. Anything
 * unknown, or any check that throws, is `unavailable`.
 *
 * FROZEN WIRE CONTRACT (the Settings UI codes against exactly this shape).
 */
export type ComputerUpdateState = 'up_to_date' | 'available' | 'updating' | 'unavailable' | 'failed';
export type ComputerUpdateStage = 'saving_files' | 'starting_computer' | 'checking_computer' | 'opening_code';
export interface ComputerUpdateStatus {
    ok: true;
    computerId: string;
    provider: 'aws-ec2' | 'cloudflare';
    state: ComputerUpdateState;
    restartRequired: boolean;
    reason: string | null;
    percent: number | null;
    stage: ComputerUpdateStage | null;
}

type Milestone = { percent: number; stage: ComputerUpdateStage } | undefined;
const FAILED_PHASES: readonly ImageJobPhase[] = ['failed', 'cancelled', 'recovered'];

const engine = () => import('./aws-auto-update');

/** The computer's active image job, read under the store's locks; never dispatched. Unreadable is no job. */
async function activeJob(db: PlacementDb, computerId: string): Promise<ImageJob | null> {
    try {
        const { createImageJobStore } = await import('./aws-rebase-store');
        return (await createImageJobStore(db).inspect(computerId)).job;
    } catch {
        return null;
    }
}

/** This owner's automatic (open-driven) job, or null for none, an operator's job, or one under operator recovery. */
async function ownedAutomaticJob(db: PlacementDb, computerId: string, ownerUserId: string): Promise<ImageJob | null> {
    const job = await activeJob(db, computerId);
    if (!job || job.ownerUserId !== ownerUserId || job.recoveryDocument) return null;
    const { isAutomaticImageJob } = await import('./aws-rebase-orchestrator');
    return isAutomaticImageJob(job) ? job : null;
}

/** The lower this region's deployment boots: `undefined` when none is pinned, `null` when the deployment is unreadable. */
function deploymentLower(region: string | null): string | undefined | null {
    if (!region) return null;
    const read = readLifecycleDeployments(process.env, [region]);
    if (!read.ok) return null;
    return read.deployments[region]?.lowerImageDigest;
}

/**
 * The engine's own release rule (`rebaseReleaseCandidates` / `resolveRebaseReleases`), with nothing observed: the
 * recorded lower must be a registry source whose single step reaches the deployment's target. A lower shared by
 * several releases is resolved by an EC2 observation at prepare, so here every candidate must resolve. Throws
 * (`source_digest_unknown`, `release_mismatch`, `unsupported_predecessor`, a schema error) otherwise.
 */
function assertReleaseSupported(region: string, lower: string | null): void {
    const entry = (parseRebaseJson(process.env[LIFECYCLE_DEPLOYMENTS_ENV] ?? '{}', 65536) as Record<string, unknown>)[region];
    const { sources } = rebaseReleaseCandidates(entry, lower);
    for (const source of sources) resolveRebaseReleases(entry, lower, sources.length > 1 ? source.amiId : undefined);
}

/**
 * The read-only preflight before `available` may be said, in the order the engine itself would refuse. Null when
 * eligible, else the `unavailable` reason. Nothing here reserves, dispatches or writes.
 */
async function updateBlocker(db: PlacementDb, p: Placement, lower: string | null, ownerUserId: string,
    firstParty: boolean): Promise<string | null> {
    const auto = await engine();
    // The engine's own rollout classification, read once (staging, opt-in, cohort, then admission and the kill switch,
    // which a live owner update permit lifts for this owner's own first-party request only).
    // `paused` (a lower mismatch already brought us here) is checked before predecessor and plan, so it never claims
    // those passed.
    const rollout = auto.automaticImageUpdateRollout(p.computerId, firstParty ? ownerUserId : undefined);
    if (rollout === 'not_offered') return 'update_not_offered';
    // An unrecorded lower proves no older release, and the engine refuses it (`source_digest_unknown`) paused or not:
    // waiting out a pause would never help. Offered, it meets the source check below in its usual order (after busy).
    if (rollout === 'paused') return lower === null ? 'update_unsupported' : 'updates_paused';
    // Offered under the pause means the owner update permit: only for the exact STOPPED placement it binds, never a Stop.
    const admission = readAwsAdmissionConfig(process.env);
    if (admission.enabled && admission.killSwitch && !ownerUpdatePermitBindsPlacement(process.env, p, lower, new Date())) return 'updates_paused';
    // Any lifecycle work on the placement, or a state an owner Stop cannot settle into STOPPED, is busy.
    if (p.lifecycleJobId || (p.state !== 'RUNNING' && p.state !== 'STOPPED')) return 'computer_busy';
    try {
        // A size switch or a whole-computer restart in flight owns the computer until it ends.
        const meta = await readComputerMeta(db, { computerId: p.computerId, userId: ownerUserId });
        if (!meta) return 'computer_busy';
        if (meta.transition && TRANSITION_IN_FLIGHT.includes(resolveTransition(meta.transition, p, new Date()).phase)) return 'computer_busy';
    } catch { return 'computer_busy'; }
    try { assertReleaseSupported(p.region!, lower); } catch { return 'update_unsupported'; }
    // The engine's prepare refuses a source without its full identity (e.g. a null fsUuid): never offer a Stop for it.
    const { hasImageSourceIdentity } = await import('./aws-rebase-orchestrator');
    if (!hasImageSourceIdentity(p)) return 'update_unsupported';
    try {
        // The NEXT start's allowance, even while the current session runs (never the running-session shortcut).
        if (!await auto.automaticImageUpdatePlanAllows(p.computerId, ownerUserId, p.instanceType, { freshStart: true })) return 'plan_not_eligible';
    } catch { return 'plan_not_eligible'; }
    return null;
}

/**
 * `request`: false is the read-only status; true may start (a STOPPED eligible computer) or join; `'join'` (Settings'
 * update watch) only advances this owner's automatic job already holding the computer and never starts one, so a
 * Settings-only update keeps moving after its snapshot without a Code open. `firstParty`: the owner's own first-party
 * Settings request, computed by the route from the request itself.
 */
export async function ownerImageUpdate(db: PlacementDb, computerId: string, ownerUserId: string, request: boolean | 'join',
    firstParty = false): Promise<ComputerUpdateStatus> {
    const answer = (state: ComputerUpdateState, fields: Partial<ComputerUpdateStatus> = {}): ComputerUpdateStatus => ({
        ok: true, computerId, provider: 'aws-ec2', state, restartRequired: false, reason: null, percent: null, stage: null, ...fields,
    });
    const unavailable = (reason: string) => answer('unavailable', { reason });
    const updating = (milestone: Milestone) => answer('updating', { percent: milestone?.percent ?? null, stage: milestone?.stage ?? null });
    const failed = (code: string | null) => answer('failed', { reason: code ?? 'computer_update_failed' });
    // A Cloudflare computer starts on the Worker's current image (worker/wrangler.toml) every time: nothing to offer.
    const cloudflare = () => answer('unavailable', { provider: 'cloudflare', reason: 'cloudflare_current_on_start' });

    /** Map one engine answer onto the contract. `joined`: the request only joined a job already in flight. */
    const settle = async (result: ImageRebaseResponse | null, joined: boolean): Promise<ComputerUpdateStatus> => {
        if (!result) return unavailable('update_not_offered');
        const { status, body } = result;
        if (body.jobId && body.phase === 'succeeded' && body.eligible) return answer('up_to_date');
        if (body.jobId && body.phase && FAILED_PHASES.includes(body.phase)) return failed(body.failureCode);
        if (body.failureCode === 'operator_required') return unavailable('operator_required');
        const wait = automaticImageUpdateWait(result);
        if (wait) return updating(wait.milestone);
        if (body.jobId) return updating(imageUpdateMilestone(body.phase));
        // A join whose bound job was replaced in between (`source_identity_mismatch`, no job) advanced nothing: report the
        // job store as it stands, read only.
        if (body.failureCode === 'image_job_conflict' || (joined && body.failureCode === null)
            || (joined && body.jobId === null && body.failureCode === 'source_identity_mismatch')) {
            const job = await ownedAutomaticJob(db, computerId, ownerUserId);
            if (job?.phase === 'failed') return failed(job.failureCode);
            return job ? updating(imageUpdateMilestone(job.phase)) : unavailable('computer_busy');
        }
        // Before any job, a bare 409 after a passing preflight is the engine's own plan check (`canBoot`) refusing.
        if (status === 409 && body.failureCode === null) return unavailable('plan_not_eligible');
        if (body.failureCode === 'source_digest_unknown' || body.failureCode === 'unsupported_predecessor' || body.failureCode === 'release_mismatch')
            return unavailable('update_unsupported');
        if (body.failureCode) return failed(body.failureCode);
        return unavailable('computer_busy');
    };

    if (!isPlacementReadEnabled(process.env) || await readPlacementProvider(db, computerId) !== 'aws-ec2') return cloudflare();

    let p: Placement | null;
    try {
        p = (await readPlacement(db, computerId, ownerUserId)).record;
    } catch (error) {
        if (error instanceof PlacementOwnerError) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
        if (!(error instanceof ImageJobConflictError)) throw error;
        // A job holds the computer (readPlacement checks the owner before this fence). Only this owner's automatic job is ours.
        const job = await ownedAutomaticJob(db, computerId, ownerUserId);
        if (!job) return unavailable('computer_busy');
        if (job.phase === 'failed') return failed(job.failureCode);
        if (!request) return updating(imageUpdateMilestone(job.phase));
        // A second click (or the watch's join) advances exactly the job just read: bound by id, so a job that replaced it
        // in between is never advanced here, and with allowStart false nothing new is ever reserved.
        return settle(await (await engine()).advanceStagingImageJob(db, computerId, ownerUserId, false,
            { expectedJobId: job.jobId }, firstParty), true);
    }
    if (!p || p.provider !== 'aws-ec2') return cloudflare();

    const target = deploymentLower(p.region);
    // An unreadable deployment proves nothing either way: say the status is unknown (Settings offers a read-only re-check).
    if (target === null) return unavailable('update_status_unknown');
    // The same comparison aws-ec2.ts makes before any lease (`computer_rebase_required`).
    const lower = await readRecordedLowerDigest(db, computerId);
    if (!target || lower === target) return answer('up_to_date');

    // Fresh on every GET and POST: a POST revalidates here, immediately before any reservation or dispatch.
    const blocker = await updateBlocker(db, p, lower, ownerUserId, firstParty);
    if (blocker) return unavailable(blocker);
    // The update snapshots a stopped volume. A RUNNING computer is eligible once stopped; a request for it is the
    // pre-Stop authority check and changes nothing.
    if (p.state !== 'STOPPED') return answer('available', { restartRequired: true, reason: 'stop_required' });
    // A status read, or a join with no job holding the computer: never a start.
    if (request !== true) return answer('available');
    return settle(await (await engine()).advanceStagingImageJob(db, computerId, ownerUserId, true, undefined, firstParty), false);
}
