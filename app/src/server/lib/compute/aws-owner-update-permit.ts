/**
 * Staging-only owner update permit: while the operations pause (`EZIL_AWS_KILL_SWITCH`) is on, ONE named owner's own
 * first-party Settings Update or Code open may run the ordinary automatic image update (`aws-auto-update.ts`) for ONE
 * named computer, from ONE recorded source allocation and lower, to ONE pinned target release, until a bounded expiry.
 *
 * It is not a second migration path and not the operator's retained hop: the job is the automatic-classified one
 * (`automaticJobId`), resolved, snapshotted and launched by the same engine and store, with no retained pin, no
 * `allowRetainedTarget` and no operator signature. It removes only the `kill_switch` reason, and only where the pause
 * is judged: the rollout classification, the reservation, launch admission and a first StartExecution.
 *
 * 🔴 FAIL CLOSED. The permit is read only when ALL of these hold, and any doubt is the ordinary pause:
 * - the deployment is os-staging (`EZIL_AWS_ENROLL_URL` is the staging enroll URL);
 * - AWS admission is enabled and the kill switch is on (with it off this module changes nothing);
 * - `EZIL_AWS_AUTO_REBASE=1` and the computer is in `EZIL_AWS_AUTO_REBASE_COMPUTER_IDS` (the existing rollout opt-in);
 * - `EZIL_AWS_OWNER_UPDATE_PERMIT` is exactly the strict schema below (at most 1024 bytes);
 * - `expiresAt` is later than the trusted clock and at most six hours ahead of it.
 * The reservation, admission and dispatch then also require the job to be automatic-classified, to name exactly the
 * permit's owner, computer, source generation, lease epoch, fence token and lower, and the live registry to still
 * resolve that lower to the permit's target manifest (and, where given, the job's own deployment).
 *
 * Pinning the source allocation makes the permit one-shot: a finished update moves the generation and lease epoch,
 * so the same permit can never start a second job.
 *
 * Contract, and same-job reauthorization after an expiry: docs/aws-computers/OWNER-UPDATE-PERMIT-CONTRACT.md.
 */
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { automaticImageUpdateCohortIncludes, readAwsAdmissionConfig, readAwsEnrollUrl, type Env } from './aws-config';
import { isAutomaticImageJob } from './aws-auto-update-job';
import { LIFECYCLE_DEPLOYMENTS_ENV } from './aws-intent';
import { parseRebaseJson, RebaseCounter, RebaseDigest, RebaseHash, RebaseTime, RebaseUuid } from './aws-rebase-json';
import { rebaseManifestSha256, rebaseReleaseCandidates, type RebaseRelease } from './aws-rebase-release';

export const OWNER_UPDATE_PERMIT_ENV = 'EZIL_AWS_OWNER_UPDATE_PERMIT';
const STAGING_ENROLL_URL = 'https://os-staging.ezil.work/api/compute/aws/enroll';
/** The latest `expiresAt` the permit is accepted with, measured from the trusted clock. */
export const OWNER_UPDATE_PERMIT_MAX_MS = 6 * 3_600_000;

const PermitSchema = z.object({
    schemaVersion: z.literal(1),
    computerId: RebaseUuid,
    ownerUserId: RebaseUuid,
    sourceGeneration: RebaseCounter,
    sourceLeaseEpoch: RebaseCounter,
    sourceFenceToken: RebaseUuid,
    sourceLowerDigest: RebaseDigest,
    targetManifestSha256: RebaseHash,
    expiresAt: RebaseTime,
}).strict();
type Permit = z.infer<typeof PermitSchema>;

function readPermit(env: Env): Permit | null {
    const raw = env[OWNER_UPDATE_PERMIT_ENV];
    if (raw === undefined || readAwsEnrollUrl(env) !== STAGING_ENROLL_URL || env.EZIL_AWS_AUTO_REBASE !== '1') return null;
    const config = readAwsAdmissionConfig(env);
    if (!config.enabled || !config.killSwitch) return null;
    let parsed: unknown;
    try { parsed = parseRebaseJson(raw, 1024); } catch { return null; }
    const permit = PermitSchema.safeParse(parsed);
    if (!permit.success || !automaticImageUpdateCohortIncludes(permit.data.computerId, env)) return null;
    return permit.data;
}

function windowHolds(permit: Permit, now: Date): boolean {
    const left = Date.parse(permit.expiresAt) - now.getTime();
    return left > 0 && left <= OWNER_UPDATE_PERMIT_MAX_MS;
}

/**
 * The rollout's question, before any placement read: does a live permit name this owner's computer? The source
 * allocation, lower and target are bound later, under the store's lock. Callers ask only for a first-party owner request.
 */
export function ownerUpdatePermitNames(env: Env, computerId: string, ownerUserId: string, now: Date): boolean {
    const permit = readPermit(env);
    return !!permit && permit.computerId === computerId.toLowerCase() && permit.ownerUserId === ownerUserId.toLowerCase()
        && windowHolds(permit, now);
}

/**
 * Settings' read-only preflight under the pause: does the live permit bind this STOPPED placement's own source allocation
 * and recorded lower? A RUNNING computer never is (its Stop would move the allocation and the reservation would refuse),
 * so a Stop is never advised for an update the permit could not carry.
 */
export function ownerUpdatePermitBindsPlacement(env: Env, p: { computerId: string; ownerUserId: string; state: string;
    generation: number; leaseEpoch: number; fenceToken: string | null; region: string | null }, lower: string | null, now: Date): boolean {
    const permit = readPermit(env);
    if (!permit || !windowHolds(permit, now) || p.state !== 'STOPPED' || permit.computerId !== p.computerId
        || permit.ownerUserId !== p.ownerUserId || permit.sourceGeneration !== p.generation
        || permit.sourceLeaseEpoch !== p.leaseEpoch || permit.sourceFenceToken !== p.fenceToken
        || permit.sourceLowerDigest !== lower || !p.region) return false;
    // The live registry must still resolve this lower to the permit's pinned target.
    try {
        const map = parseRebaseJson(env[LIFECYCLE_DEPLOYMENTS_ENV] ?? '{}', 65536) as Record<string, unknown>;
        return rebaseManifestSha256(rebaseReleaseCandidates(map[p.region], lower).target) === permit.targetManifestSha256;
    } catch {
        return false;
    }
}

export interface OwnerUpdatePermitJob {
    jobId: string;
    computerId: string;
    ownerUserId: string;
    region: string;
    sourceGeneration: number;
    sourceLeaseEpoch: number;
    sourceFenceToken: string;
    fromDigest: string;
    targetRelease: RebaseRelease;
}

/**
 * The full binding for one automatic job under the pause: the permit is live on `now` (a wall clock read under the
 * admission lock), the job is automatic-classified and names exactly the permit's owner, computer, allocation and lower,
 * and the live registry still resolves that lower to the permit's target manifest and, when given, to `deployment`.
 * Any doubt is false.
 */
export function ownerUpdatePermitHolds(env: Env, job: OwnerUpdatePermitJob, now: Date, deployment?: unknown): boolean {
    try {
        const permit = readPermit(env);
        if (!permit || !windowHolds(permit, now) || !isAutomaticImageJob(job)) return false;
        if (permit.computerId !== job.computerId || permit.ownerUserId !== job.ownerUserId
            || permit.sourceGeneration !== job.sourceGeneration || permit.sourceLeaseEpoch !== job.sourceLeaseEpoch
            || permit.sourceFenceToken !== job.sourceFenceToken || permit.sourceLowerDigest !== job.fromDigest
            || permit.targetManifestSha256 !== rebaseManifestSha256(job.targetRelease)) return false;
        const map = parseRebaseJson(env[LIFECYCLE_DEPLOYMENTS_ENV] ?? '{}', 65536) as Record<string, unknown>;
        const live = rebaseReleaseCandidates(map[job.region], job.fromDigest);
        return rebaseManifestSha256(live.target) === permit.targetManifestSha256
            && (deployment === undefined || isDeepStrictEqual(live.deployment, deployment));
    } catch {
        return false;
    }
}

/** One line per permit decision under the pause: the computer's first 8 characters, the step and the outcome. */
export function logOwnerUpdatePermit(computerId: string, step: 'reserve' | 'launch' | 'dispatch',
    outcome: 'admitted' | 'refused' | 'not_held'): void {
    console.info(JSON.stringify({ event: 'aws-owner-update-permit', computer: computerId.slice(0, 8), step, outcome }));
}
