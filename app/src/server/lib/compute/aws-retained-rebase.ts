import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { readAwsAdmissionConfig, readAwsEnrollUrl, type Env } from './aws-config';
import { LIFECYCLE_DEPLOYMENTS_ENV } from './aws-intent';
import { parseRebaseJson, RebaseCounter, RebaseDigest, RebaseHash, RebaseTime, RebaseUuid } from './aws-rebase-json';
import type { ImagePlacement } from './placement';
import { rebaseManifestSha256, rebaseReleaseCandidates, type RebaseRelease } from './aws-rebase-release';

const ApprovalSchema = z.object({
    schemaVersion: z.literal(1),
    computerId: RebaseUuid,
    ownerUserId: RebaseUuid,
    sourceGeneration: RebaseCounter,
    sourceLeaseEpoch: RebaseCounter,
    sourceFenceToken: RebaseUuid,
    sourceLowerDigest: RebaseDigest,
    activeManifestSha256: RebaseHash,
    retainedManifestSha256: RebaseHash,
    interveningManifestSha256: RebaseHash.optional(),
    /** A second pinned intermediate, never alone: retained -> intervening -> second intervening -> active. */
    secondInterveningManifestSha256: RebaseHash.optional(),
    /** Only with this may the hop's signed launch pass the staging AWS pause (`pausedRetainedLaunchHolds`). */
    pausedLaunchExpiresAt: RebaseTime.optional(),
}).strict().refine(a => a.secondInterveningManifestSha256 === undefined || a.interveningManifestSha256 !== undefined);

function readApproval(env: Env) {
    if (readAwsEnrollUrl(env) !== 'https://os-staging.ezil.work/api/compute/aws/enroll') throw new Error('operator_required');
    let raw: unknown;
    try { raw = parseRebaseJson(env.EZIL_AWS_RETAINED_REBASE_APPROVAL ?? '', 4096); }
    catch { throw new Error('operator_required'); }
    const parsed = ApprovalSchema.safeParse(raw);
    if (!parsed.success) throw new Error('operator_required');
    return parsed.data;
}

export function readRetainedRebaseApproval(env: Env, placement: ImagePlacement, sha256: string) {
    if (placement.state !== 'STOPPED' || placement.lifecycleJobId) throw new Error('operator_required');
    const approval = readApproval(env);
    if (approval.computerId !== placement.computerId || approval.ownerUserId !== placement.ownerUserId
        || approval.sourceGeneration !== placement.generation || approval.sourceLeaseEpoch !== placement.leaseEpoch
        || approval.sourceFenceToken !== placement.fenceToken || approval.sourceLowerDigest !== placement.lowerImageDigest
        || approval.retainedManifestSha256 !== sha256) throw new Error('operator_required');
    return approval;
}

interface SourceAllocation {
    computerId: string;
    sourceGeneration: number;
    sourceLeaseEpoch: number;
    sourceFenceToken: string;
}

/** Preserve the signed-only classification after config rotation without a new job column. */
export function retainedRebaseJobId(source: SourceAllocation, sha256: string): string {
    const hex = createHash('sha256').update(JSON.stringify([
        'aws-image-retained-operator-hop-v1', source.computerId, source.sourceGeneration,
        source.sourceLeaseEpoch, source.sourceFenceToken, sha256,
    ])).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-b${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isRetainedRebaseJob(job: SourceAllocation & { jobId: string; targetRelease: RebaseRelease }): boolean {
    return job.jobId === retainedRebaseJobId(job, rebaseManifestSha256(job.targetRelease));
}

/** The latest `pausedLaunchExpiresAt` admission accepts, measured from the admission's own clock. */
export const PAUSED_RETAINED_LAUNCH_MAX_MS = 6 * 3_600_000;

type RetainedLaunchJob = SourceAllocation & { jobId: string; ownerUserId: string; region: string; fromDigest: string; targetRelease: RebaseRelease };

/** The paused window of `approval` for exactly this job: its bindings, its expiry judged on `now`, and the live chain. */
function pausedWindowHolds(env: Env, approval: ReturnType<typeof readApproval>, job: RetainedLaunchJob, deployment: unknown, now: Date): boolean {
    const config = readAwsAdmissionConfig(env);
    if (!config.enabled || !config.killSwitch || !isRetainedRebaseJob(job)) return false;
    const expiresAt = Date.parse(approval.pausedLaunchExpiresAt ?? '');
    if (!(expiresAt > now.getTime() && expiresAt - now.getTime() <= PAUSED_RETAINED_LAUNCH_MAX_MS)) return false;
    if (approval.computerId !== job.computerId || approval.ownerUserId !== job.ownerUserId
        || approval.sourceGeneration !== job.sourceGeneration || approval.sourceLeaseEpoch !== job.sourceLeaseEpoch
        || approval.sourceFenceToken !== job.sourceFenceToken || approval.sourceLowerDigest !== job.fromDigest
        || approval.retainedManifestSha256 !== rebaseManifestSha256(job.targetRelease)) return false;
    const map = parseRebaseJson(env[LIFECYCLE_DEPLOYMENTS_ENV] ?? '{}', 65536) as Record<string, unknown>;
    const chain = rebaseReleaseCandidates(map[job.region], job.fromDigest, approval);
    return rebaseManifestSha256(chain.target) === rebaseManifestSha256(job.targetRelease) && isDeepStrictEqual(chain.deployment, deployment);
}

/**
 * Staging only: may this signed retained hop's launch pass the AWS pause (`EZIL_AWS_KILL_SWITCH`)? Called by
 * `admitLaunch` inside its transaction after the admission lock and placement read, for the operator route's launch only.
 * True only when the pause is on, the job is retained-classified, the approval (`readRetainedRebaseApproval`) still names
 * this STOPPED placement's source allocation and lower and pins the job's own target manifest, its `pausedLaunchExpiresAt`
 * is later than `now` and at most six hours ahead, and the registry still proves that exact chain to the job's target and
 * `deployment`. Any doubt is false: the ordinary `kill_switch` refusal. Every other admission reason still refuses.
 * `now` must be a trusted wall clock read under the lock, never a time taken before the lock wait.
 */
export function pausedRetainedLaunchHolds(env: Env, p: ImagePlacement, job: RetainedLaunchJob, deployment: unknown, now: Date): boolean {
    try {
        const approval = readRetainedRebaseApproval(env, p, rebaseManifestSha256(job.targetRelease));
        return p.region === job.region && p.lowerImageDigest === job.fromDigest && pausedWindowHolds(env, approval, job, deployment, now);
    } catch {
        return false;
    }
}

/**
 * Staging only: may a FIRST provider StartExecution of this admitted retained launch be issued while the pause is on?
 * Called by the store's dispatch authority under the lock, after admission moved the placement to STARTING (so the
 * approval binds the job's own source allocation and lower, not the placement's). The same live paused window as
 * admission, on a wall clock read under the lock; an execution already started is never judged by this.
 */
export function pausedRetainedDispatchHolds(env: Env, job: RetainedLaunchJob, deployment: unknown, now: Date): boolean {
    try { return pausedWindowHolds(env, readApproval(env), job, deployment, now); }
    catch { return false; }
}

/** One line per paused-launch decision: the computer's first 8 characters and the outcome, nothing else. */
export function logPausedRetainedLaunch(computerId: string, outcome: 'admitted' | 'refused' | 'not_held'): void {
    console.info(JSON.stringify({ event: 'aws-retained-paused-launch', computer: computerId.slice(0, 8), outcome }));
}
