import { POOL_TYPES, type PoolClass } from './ready-pool';
import { isPoolReleaseRecovering } from './aws-pool-release-recovery';
import { isStalledPoolAdoptPending } from './aws-pool-adopt-stall';
import { settleReplacementGeneration } from './aws-rebase-generation';
import { adoptRecoveryReplay, matchesAdoptRecovery, failPoolOpenRelease, isPoolOpenRelease, poolAdoptSource, POOL_OPEN_RELEASE, POOL_OPEN_RELEASE_FAILED } from './aws-pool-recovery';
import { readRecordedLowerDigest, writePoolOpen } from './placement';
import { PoolCapacityPressure } from './aws-pool-errors';
import { cancelComputerDemand } from './aws-pool-demand';
import { demandDeploymentDigest, type CapacityDemand } from './capacity-demand';
/**
 * aws-ec2 provider (docs/AWS-COMPUTERS.md C-1, C-3).
 *
 * Two shapes:
 * - `createAwsEc2StubProvider`: no database. Refuses `aws_disabled` with the
 *   flag off and throws `AwsProviderNotImplementedError` with it on.
 * - `createAwsEc2Provider`: the real lifecycle path. It reads and writes
 *   placements only through `placement.ts`/`admission.ts`, and starts
 *   lifecycle executions only through an injected `LifecycleStarter`. With a
 *   missing starter, tier source or enrollment URL it refuses BEFORE any
 *   write (`aws_lifecycle_unconfigured`, `aws_tier_unavailable`,
 *   `aws_enrollment_unavailable`), so a half-configured deployment never
 *   leaves a placement without an execution.
 *
 * C-6 enrollment material is issued HERE, for every boot that launches or
 * starts an instance: a one-time nonce whose sha256 and deadline are written
 * in the SAME statement as the placement change that admits the boot, and
 * whose plaintext goes only into that intent's user data (`aws-enroll.ts`).
 *
 * Persistence model: the computer's disk is a retained EBS data volume.
 * With pool mode on, session end releases the host and keeps the volume;
 * wake adopts a clean host or falls back to cold replacement. Otherwise the
 * configured start/replace behavior applies. Processes and RAM are not preserved. A wake stays in the placement's region: a full region
 * answers `capacity_unavailable`, it never moves the computer.
 */

import { randomBytes as nodeRandomBytes, randomUUID } from 'node:crypto';

// Migration provisions use the same lease builder, with its optional restore input.
export { buildEnrollmentUserData as buildAwsProvisionUserData } from './aws-enroll';

import { runAdmission, type AdmissionRefusal, type AdmissionRequest } from './admission';
import {
    dataGiBForNewVolume,
    instanceTypeForTier,
    isAwsComputersEnabled,
    readAwsAdmissionConfig,
    readAwsEnrollUrl,
    readAwsWakeMode,
    type AwsTier,
    type AwsWakeMode,
    type Env,
} from './aws-config';
import { buildEnrollmentUserData, EnrollmentUserDataError, issueEnrollmentNonce, type Ec2EnrollmentDescriber, type TunnelClient } from './aws-enroll';
import {
    buildLifecycleWork,
    currentGenerationIntent,
    LifecycleIntentInvalidError,
    readLifecycleDeployments,
    type LifecycleDeployment,
    type LifecycleIntent,
    type LifecycleOperation,
    type LifecycleWork,
} from './aws-intent';
import { ENROLLMENT_FAILED, INSTANCE_LOST, isEnrollmentHostRetire, reservePoolHostForBoot, markLifecycleStartUnknown, PlacementOwnerError, readPlacement, renewPlacementLease, transitionPlacement, type Placement, type PlacementDb, type PlacementState } from './placement';
import type { Ec2ComputerResourceFinder, Ec2ReplacementDescriber, Ec2VolumeDescriber } from './aws-clients';
import type { ComputeMeter } from '@/server/billing/v2/compute-meter';
import { recordComputeMeter } from '@/server/billing/v2/compute-meter-observation';
import { applyLifecycleReceipt, isPoolMode, lifecycleExecutionArn, POOL_RELEASED, sessionEndWork, type PoolDeps, enforceSessionLimits, FLEET_RECONCILE_LIMIT, reconcileAwsFleet, reconcileGuestStop, sessionLimitCaps, settleUnconfirmedAwsPlacement, startLifecycleJob, type LifecycleExecutionReader, type SessionLimit } from './aws-receipts';
import type { ActivityResult, ComputeCtx, ComputeProvider, ComputeStatus, ComputerRef, EnsureResult, StopResult, TerminateResult } from './provider';
import { paidComputeUnmetered, paidUserHoursExemption } from './paid-compute-policy';
import { plusPlanIds, tierForEntitlement, type EntitlementRecord } from './tier';
import { requestAwsRestart } from './aws-restart';
import { poolPriorityForEntitlement } from './select';
import { releaseHealOf } from './release-heal';
import { readStageRetainedBootAllowance, stageRetainedBootStopped, type StageRetainedBootExpected } from './aws-stage-retained-boot';

export const AWS_DISABLED = 'aws_disabled';

export class AwsProviderNotImplementedError extends Error {
    constructor(operation: string) {
        super(`aws-ec2 provider is not implemented: ${operation}`);
        this.name = 'AwsProviderNotImplementedError';
    }
}

export function createAwsEc2StubProvider(readEnv: () => Env = () => process.env): ComputeProvider {
    const gate = (operation: string): void => {
        if (isAwsComputersEnabled(readEnv())) throw new AwsProviderNotImplementedError(operation);
    };
    return {
        kind: 'aws-ec2',
        ensure: async () => {
            gate('ensure');
            return { ok: false, error: AWS_DISABLED, errorCode: AWS_DISABLED, retryable: false };
        },
        status: async () => {
            gate('status');
            return { ok: false, error: AWS_DISABLED };
        },
        activity: async () => {
            gate('activity');
            return { ok: false, error: AWS_DISABLED };
        },
        restart: async () => {
            gate('restart');
            return { ok: false, outcome: AWS_DISABLED, error: AWS_DISABLED };
        },
        stop: async () => {
            gate('stop');
            return { ok: false, terminated: false, outcome: AWS_DISABLED, error: AWS_DISABLED };
        },
        terminate: async () => {
            gate('terminate');
            return { ok: false, terminated: false, outcome: AWS_DISABLED, error: AWS_DISABLED };
        },
    };
}

export const awsEc2StubProvider: ComputeProvider = createAwsEc2StubProvider();

// ── Real provider ────────────────────────────────────────────────────────

/** Starts one execution. Resolves only when AWS accepted it; throws otherwise. */
export interface LifecycleStarter {
    start(region: string, work: { stateMachineArn: string; name: string; input: string }): Promise<void>;
}

/** terminate: a retire job is recorded and running (or its receipt is pending). */
export const AWS_RETIRING = 'retiring';
/** terminate: a stop job is recorded; the background reconcile retires the computer once it is STOPPED. */
export const AWS_RETIRE_AFTER_STOP = 'retire_after_stop';
/** Outcomes after which `computer.delete` may soft-delete: a lifecycle job that ends the instance is durably recorded. */
export const AWS_RETIREMENT_UNDERWAY: readonly string[] = [AWS_RETIRING, AWS_RETIRE_AFTER_STOP];

/** A guarded stop: the placement is no longer exactly the one the caller read (owner, generation, lease, instance, fence, RUNNING, no job). */
export const AWS_STOP_GUARD_MISMATCH = 'stop_guard_mismatch';
/** A guarded stop: the caller's final confirmation refused (or threw) on the fresh row; nothing was written. */
export const AWS_STOP_GUARD_REFUSED = 'stop_guard_refused';

/**
 * A guarded AUTOMATIC stop (the billing sweep's explicit Free override reconciliation, provider-reverse-override.ts).
 * The ordinary `stop` deliberately cancels the owner's pending capacity demand first and then stops whatever RUNNING
 * placement it reads next (a newer lease included), so a caller's precheck is no fence. With a guard the stop cancels
 * nothing and acts only on EXACTLY the placement the caller read: the fresh row must carry the expected owner,
 * generation, lease epoch, instance and fence token, be RUNNING with no lifecycle job, and `confirm` must accept that
 * fresh row immediately before the draining compare-and-swap (which itself fences owner, generation, lease epoch, state
 * and job: C-3). Any other row, a refusal or a throw stops nothing (`AWS_STOP_GUARD_MISMATCH` / `AWS_STOP_GUARD_REFUSED`).
 * Only `stop` reads it; `ensure`, `terminate` and the receipts never do.
 */
export interface AwsStopGuard {
    expected: Pick<Placement, 'ownerUserId' | 'generation' | 'leaseEpoch' | 'instanceId' | 'fenceToken'>;
    confirm(fresh: Placement): Promise<boolean>;
}

export interface AwsProviderDeps {
    pool?: PoolDeps;
    /** Present only for a guarded automatic stop (`AwsStopGuard`); the user's own stop never carries one. */
    stopGuard?: AwsStopGuard;
    /** Background stall retries may only act on this failed epoch, never renew a ready session. */
    recoveryExpected?: Pick<Placement, 'generation' | 'leaseEpoch'>;
    db: PlacementDb;
    meter?: ComputeMeter;
    env?: () => Env;
    now?: () => Date;
    /** Lower-case uuid v4. */
    newId?: () => string;
    starter?: LifecycleStarter;
    /** The caller's resolved record; null means the read found no entitlement. */
    entitlement?: EntitlementRecord | null;
    /** Legacy tier source for callers that do not supply a resolved record. */
    tierFor?: (userId: string) => Promise<AwsTier>;
    /**
     * Paid compute policy v1: whether the CALLER holds a verified active Standard/Premium plan (from the same lazily
     * resolved entitlement as `tierFor`). Absent: read billing for the caller. Any failure: not exempt.
     */
    paidCompute?: () => Promise<boolean>;
    /**
     * Round 6 R2-3: the owner's active paid plan still waits for its new period's compute grant, so the tier reads
     * Free for a moment (billing compute-access `computeGrantPending`; the default imports it lazily, like progress.ts).
     */
    grantPending?: (userId: string) => Promise<boolean>;
    /** Source of the enrollment nonce's 32 bytes (tests make it deterministic). */
    randomBytes?: (n: number) => Buffer;
    /** Reads lifecycle executions so `status` can apply their receipts. Without it nothing is reconciled. */
    executions?: LifecycleExecutionReader;
    /** GW-1, to fence (delete) a stopped generation's tunnel. */
    tunnels?: TunnelClient;
    /**
     * Read-only EC2 describe (the enrollment describer). Catches a guest-initiated idle
     * stop (R9), which no lifecycle job reports. Without it such a stop is never seen.
     */
    describer?: Pick<Ec2EnrollmentDescriber, 'describeForEnrollment'> & Partial<Ec2VolumeDescriber> & Partial<Ec2ComputerResourceFinder & Ec2ReplacementDescriber>;
    /** Lease length: set at provision and at every wake, renewed by the owner's presence. */
    leaseSeconds?: number;
    /** Backoff between StartExecution attempts whose answer was lost; tests inject an instant one. */
    sleep?: (ms: number) => Promise<void>;
}

/**
 * How recent the owner's presence must be to renew a lease: the shell's own
 * `ACTIVITY_FRESH_MS` (shell/ezil/activity-heartbeat.js, 30 min), past which it stops
 * heartbeating, and the value its release beat reports. Presence at least this old
 * renews nothing.
 */
export const AWS_PRESENCE_FRESH_MS = 30 * 60_000;

export type AwsComputerState = 'starting' | 'running' | 'stopping' | 'stopped' | 'error';
export interface AwsComputeStatus extends ComputeStatus {
    state?: AwsComputerState;
    placementState?: PlacementState;
    region?: string | null;
}

/** C-3 placement state → what the shell shows. Exhaustive. */
export const AWS_STATE_FOR: Readonly<Record<PlacementState, AwsComputerState>> = {
    PROVISIONING: 'starting', LEASED: 'starting', STARTING: 'starting', MOUNTING: 'starting',
    RUNNING: 'running',
    DRAINING: 'stopping', STOPPING: 'stopping',
    STOPPED: 'stopped',
    UNCONFIRMED: 'error', RECOVERING: 'error',
    RETIRING: 'error', RETIRED: 'error', PURGE_ELIGIBLE: 'error',
    WARMING: 'error', READY: 'error', CLAIMED: 'error',
};

/** Replacement admission clears the instance binding. After enrollment, use the
 * current execution's intent, already read by reconciliation, to distinguish a
 * fresh replacement from a start of the same instance. Never infer from wake mode.
 */
function isReplacementLaunching(p: Placement, input?: string): boolean {
    if (!['LEASED', 'STARTING', 'MOUNTING'].includes(p.state) || p.generation <= 1
        || !p.lifecycleJobId || !p.lifecycleDigest) return false;
    if (p.instanceId === null) return true;
    try {
        const envelope = JSON.parse(input ?? '');
        const work = buildLifecycleWork(JSON.parse(envelope.document));
        const intent = work.intent;
        return intent.operation === 'replace' && work.digest === p.lifecycleDigest
            && intent.jobId === p.lifecycleJobId && intent.computerId === p.computerId
            && intent.targetGeneration === p.generation && intent.leaseEpoch === p.leaseEpoch;
    } catch { return false; }
}

/** Refusals a user can do nothing about but wait: the region (or fleet) is full. Never answered by moving regions. */
const CAPACITY_REFUSALS: readonly AdmissionRefusal[] = ['max_running', 'region_capacity'];

const notReady = (errorCode: string, retryable = false, error = errorCode): EnsureResult => ({ ok: false, error, errorCode, retryable });

/**
 * Round 6 R2-2: one line per AWS boot decision, so a cold open beside an idle spare says why. `path` is warm (a pool
 * adopt), cold (a cold provision/replace), wait (no boot on this ask: capacity demand, a pool release first, a grant
 * pending) or none (admission refused, or rebase_required: the volume's recorded lower is not the deployment's). `reason`: adopted, or why not warm (not_pool, not_stopped, tier_free,
 * release_failed, pool_type, volume_check, no_spare, capacity, volume_attached, grant_pending), or the refusal. No id beyond 8 chars.
 */
function logAwsOpen(computerId: string, path: 'warm' | 'cold' | 'wait' | 'none', reason: string): void {
    console.info(JSON.stringify({ event: 'aws-open', computer: computerId.slice(0, 8), path, reason }));
}
/** RETRY-118: this open's capacity attempt expired. Not retryable automatically; only an explicit user Retry resets it. */
const attemptExpired = (capacityAttemptId: string): EnsureResult =>
    ({ ok: false, error: 'capacity_attempt_expired', errorCode: 'capacity_attempt_expired', retryable: false, capacityAttemptId });

export function createAwsEc2Provider(deps: AwsProviderDeps): ComputeProvider & { status(ctx: ComputeCtx, c: ComputerRef): Promise<AwsComputeStatus> } {
    const env = deps.env ?? (() => process.env);
    const now = deps.now ?? (() => new Date());
    const newId = deps.newId ?? (() => randomUUID());
    const leaseSeconds = deps.leaseSeconds ?? 3600;
    const randomBytes = deps.randomBytes ?? nodeRandomBytes;
    const recoveryMoved = (p: Placement | null) => deps.recoveryExpected && (!p || p.provider !== 'aws-ec2'
        || p.state !== 'UNCONFIRMED' || p.lastError !== ENROLLMENT_FAILED || p.lifecycleJobId !== null
        || p.generation !== deps.recoveryExpected.generation || p.leaseEpoch !== deps.recoveryExpected.leaseEpoch);

    /** Flag, admission config and every configured region's deployment, or the refusal code. */
    const configured = ():
        | { ok: true; e: Env; deployments: Record<string, LifecycleDeployment>; enrollUrl: string | null; wakeMode: AwsWakeMode }
        | { ok: false; code: string } => {
        const e = env();
        if (!isAwsComputersEnabled(e)) return { ok: false, code: AWS_DISABLED };
        const config = readAwsAdmissionConfig(e);
        if (!config.enabled) return { ok: false, code: config.reason };
        const d = readLifecycleDeployments(e, config.regions.map((r) => r.name));
        if (!d.ok) return { ok: false, code: 'aws_config_invalid' };
        // `start` without the deployment's userData-nonce feature could never enroll: fail closed.
        const wake = readAwsWakeMode(e);
        if (!wake.ok) return { ok: false, code: 'aws_config_invalid' };
        return { ok: true, e, deployments: d.deployments, enrollUrl: readAwsEnrollUrl(e), wakeMode: wake.mode };
    };

    /** The caller's own aws-ec2 placement, or null when there is none. Another owner is NOT_FOUND upstream. */
    const ownPlacement = async (c: ComputerRef): Promise<Placement | null> => {
        const { record } = await readPlacement(deps.db, c.computerId);
        if (record && record.ownerUserId !== c.userId.toLowerCase()) throw new PlacementOwnerError(record.computerId);
        return record;
    };

    /** A start, stop or retire of the placement's CURRENT generation (`currentGenerationIntent`). */
    const sameGenerationIntent = (
        p: Placement,
        operation: Extract<LifecycleOperation, 'start' | 'stop' | 'retire'>,
        deployment: LifecycleDeployment,
        extra: { userData: string | null; leaseEpoch: number },
    ): LifecycleIntent => currentGenerationIntent(p, operation, deployment, { jobId: newId(), ...extra });

    /**
     * Wake or resize by REPLACE (C-3): a new instance of the requested type boots on the
     * retained data volume as generation + 1, with a fresh fence token. The old
     * generation's instance, generation and fence are handed on as `previous*`;
     * the helper stops and terminates it, never the volume. Its launch user data
     * carries this boot's enrollment nonce, so no attribute write is needed.
     */
    const replaceIntent = (
        p: Placement,
        deployment: LifecycleDeployment,
        next: { fenceToken: string; leaseEpoch: number; userData: string; instanceType: string },
    ): LifecycleIntent => ({
        schemaVersion: 1,
        jobId: newId(),
        computerId: p.computerId.toLowerCase(),
        revision: 1,
        operation: 'replace',
        targetGeneration: p.generation + 1,
        fenceToken: next.fenceToken,
        providerInstanceId: null,
        dataVolumeId: p.volumeId,
        previousGeneration: p.generation,
        previousInstanceId: p.instanceId,
        previousFenceToken: p.fenceToken,
        deployment,
        instanceType: next.instanceType,
        dataVolumeGiB: null,
        leaseEpoch: next.leaseEpoch,
        userData: next.userData,
    });

    /**
     * Build and start the job recorded on `p` (`startLifecycleJob`: idempotent retries).
     * - `started`: accepted.
     * - `failed`: AWS REFUSED it (nothing runs): undo the placement step that preceded it.
     * - `pending`: no attempt got an answer, so the execution may be running. The placement
     *   keeps its in-flight state and its job (the authority endpoint still authorizes it),
     *   marked `lifecycle_start_unknown:<undo>`: the receipt path follows the execution, or,
     *   once it is settled that none exists, moves it to `undo` (aws-receipts.ts).
     * A prebuilt `work` is started as is.
     */
    const launch = async (owner: string, p: Placement, intent: LifecycleIntent | LifecycleWork, undo: PlacementState): Promise<'started' | 'pending' | 'invalid' | 'failed'> => {
        const region = p.region!;
        let work: LifecycleWork;
        try {
            work = 'input' in intent ? intent : buildLifecycleWork(intent);
        } catch (error) {
            if (!(error instanceof LifecycleIntentInvalidError)) throw error;
            await transitionPlacement(deps.db, { computerId: p.computerId, ownerUserId: owner, expected: p, to: undo });
            return 'invalid';
        }
        const outcome = await startLifecycleJob(deps.starter!, region, work, deps.sleep);
        if (outcome === 'started') return 'started';
        if (outcome === 'refused') {
            if (work.intent.operation === 'replace' && await settleReplacementGeneration(reconcileDeps(), p, { ...work, intent: work.intent }, true) === 'settled') return 'failed';
            await transitionPlacement(deps.db, { computerId: p.computerId, ownerUserId: owner, expected: p, to: undo, fields: { enrollNonceHash: null, enrollConsumedHash: null, enrollExpiresAt: null } });
            return 'failed';
        }
        await markLifecycleStartUnknown(deps.db, { computerId: p.computerId, ownerUserId: owner, expected: p, undo,
            ...(work.intent.operation === 'adopt' && p.lastError ? { context: p.lastError } : {}) });
        return 'pending';
    };

    const refusal = (reason: string): EnsureResult =>
        (CAPACITY_REFUSALS as readonly string[]).includes(reason) ? notReady('capacity_unavailable', false, reason) : notReady(reason);

    const grantPending = deps.grantPending ?? (async (userId: string) =>
        (await import('@/server/billing/v2/compute-access')).computeGrantPending(userId));

    const reconcileDeps = () => ({ db: deps.db, executions: deps.executions, tunnels: deps.tunnels, describer: deps.describer, starter: deps.starter, newId, clock: now, now, sleep: deps.sleep, meter: deps.meter, pool: deps.pool });

    const isAdoptRecoveryStarting = async (p: Placement): Promise<boolean> => {
        if (p.state !== 'RECOVERING' && p.state !== 'UNCONFIRMED') return false;
        const saved = adoptRecoveryReplay(p);
        if (!saved || !matchesAdoptRecovery(p, saved)) return false;
        if (p.state === 'RECOVERING') return true;
        // Failed recovery keeps its replay marker too. Only a matching live
        // execution makes an UNCONFIRMED placement a retryable wait.
        if (!deps.executions) return false;
        try {
            const arn = lifecycleExecutionArn(saved.intent.deployment, saved.intent.jobId);
            const e = await deps.executions.describe(saved.intent.deployment.region, arn);
            return e.status === 'RUNNING' && e.input === saved.input && e.executionArn === arn
                && e.stateMachineVersionArn === saved.stateMachineArn && !e.stateMachineAliasArn && e.redriveCount === 0;
        } catch { return false; }
    };

    /**
     * The caller's own placement, settled: its current receipt applied, then a
     * guest-initiated idle stop caught (aws-receipts.ts), then — unless `limits` is
     * off — a RUNNING one whose weighted hour cap is reached is stopped (`enforceSessionLimits`,
     * caps only). Status, ensure and the stale heartbeat are automatic, so a lapsed technical lease
     * alone never ends the session here (root POLICY DECISION 14:57Z / ROOT-FLEET-LEASE-INCIDENT-118:
     * guest terminal/load/flush holds keep it up). An explicit owner Stop is unchanged.
     * Returns it re-read, with the limit acted on.
     */
    const reconcileOwn = async (
        c: ComputerRef,
        p: Placement,
        deployments: Record<string, LifecycleDeployment>,
        e: Env,
        limits = true,
    ): Promise<{ placement: Placement; limit: SessionLimit | null; computeLaunching?: boolean }> => {
        const deployment = deployments[p.region ?? ''];
        if (!deployment || p.provider !== 'aws-ec2') return { placement: p, limit: null };
        let executionInput: string | undefined;
        const receiptDeps = reconcileDeps();
        const executions = deps.executions;
        if (executions) receiptDeps.executions = {
            describe: async (region, arn) => {
                const execution = await executions.describe(region, arn);
                executionInput = execution.input;
                return execution;
            },
            // Failed-adopt recovery requires complete history from the same reader.
            ...(executions.history ? { history: executions.history.bind(executions) } : {}),
        };
        await applyLifecycleReceipt(receiptDeps, p, deployment);
        let fresh = (await ownPlacement(c)) ?? p;
        if (await reconcileGuestStop(reconcileDeps(), fresh, deployment)) return { placement: (await ownPlacement(c)) ?? fresh, limit: null };
        if (!limits) return { placement: fresh, limit: null, computeLaunching: isReplacementLaunching(fresh, executionInput) };
        const limit = await enforceSessionLimits(reconcileDeps(), fresh, deployment, { now: now(), caps: sessionLimitCaps(e), enforceLeaseExpiry: false,
            userHoursExempt: owner => owner.toLowerCase() === c.userId.toLowerCase() ? callerUserHoursExempt(c.userId) : paidUserHoursExemption()(owner) });
        if (limit) fresh = (await ownPlacement(c)) ?? fresh;
        return { placement: fresh, limit, computeLaunching: isReplacementLaunching(fresh, executionInput) };
    };

    /** Paid compute policy v1 (`paid-compute-policy.ts`): the caller's exemption from the per-person monthly hour cap. */
    const callerUserHoursExempt = async (userId: string): Promise<boolean> => {
        try {
            if (deps.entitlement !== undefined) return paidComputeUnmetered(deps.entitlement);
            return deps.paidCompute ? await deps.paidCompute() : await paidUserHoursExemption()(userId);
        } catch {
            return false;
        }
    };

    /**
     * Renew the lease of the caller's RUNNING placement from the owner's PRESENCE
     * (`presenceAt`): an explicit open, or an activity heartbeat whose presence is
     * fresher than `AWS_PRESENCE_FRESH_MS`. Never shortens a lease; writes only once
     * half of it is used, so a heartbeat a minute is not a write a minute. Returns the
     * placement as it now stands.
     */
    const renewLease = async (c: ComputerRef, p: Placement, presenceAt: Date): Promise<Placement> => {
        if (p.state !== 'RUNNING' || p.provider !== 'aws-ec2') return p;
        const t = now().getTime();
        if (t - presenceAt.getTime() >= AWS_PRESENCE_FRESH_MS) return p;
        const target = presenceAt.getTime() + leaseSeconds * 1000;
        const current = p.leaseUntil?.getTime() ?? -Infinity;
        if (current >= target || (current > t && current - t > (leaseSeconds * 1000) / 2)) return p;
        const r = await renewPlacementLease(deps.db, {
            computerId: p.computerId, ownerUserId: c.userId, expected: p, presenceAt, leaseUntil: new Date(Math.max(current, target)),
        });
        return r.ok ? r.placement : p;
    };

    /** A capacity refusal may be idle-stopped rows still counted as running: settle the fleet, then refuse. */
    const capacityRefusal = async (reason: string, deployments: Record<string, LifecycleDeployment>, e: Env): Promise<EnsureResult> => {
        if ((CAPACITY_REFUSALS as readonly string[]).includes(reason)) {
            await reconcileAwsFleet(reconcileDeps(), deployments, FLEET_RECONCILE_LIMIT, { now: now(), caps: sessionLimitCaps(e) });
        }
        return refusal(reason);
    };

    /** Stop the caller's RUNNING placement through the lifecycle. Not confirmed until its receipt marks it STOPPED. */
    const startStop = async (c: ComputerRef, p: Placement, deployment: LifecycleDeployment): Promise<StopResult> => {
        if (!p.instanceId || !p.volumeId || !p.fenceToken) return { ok: false, terminated: false, outcome: 'aws_placement_incomplete', error: 'aws_placement_incomplete' };
        let work: LifecycleWork;
        try {
            work = sessionEndWork(p, deployment, newId(), deps.pool);
        } catch (error) {
            if (!(error instanceof LifecycleIntentInvalidError)) throw error;
            return { ok: false, terminated: false, outcome: 'aws_intent_invalid', error: 'aws_intent_invalid' };
        }
        // The stop's job and digest are recorded by the same compare-and-swap that starts draining.
        const draining = await transitionPlacement(deps.db, {
            computerId: p.computerId, ownerUserId: c.userId, expected: p, to: 'DRAINING',
            fields: { enrollConsumedHash: null, enrollExpiresAt: null, lifecycleJobId: work.intent.jobId, lifecycleDigest: work.digest, lastError: null },
        });
        if (!draining.ok) return { ok: false, terminated: false, outcome: 'cas_conflict' };
        const d = draining.placement;
        const r = await launch(c.userId, d, work, 'UNCONFIRMED');
        // Pending: the stop may be running; it stays DRAINING with its job for the receipt path.
        if (r === 'pending') return { ok: false, terminated: false, outcome: 'stopping' };
        if (r !== 'started') return { ok: false, terminated: false, outcome: r === 'invalid' ? 'aws_intent_invalid' : 'aws_lifecycle_start_failed' };
        await transitionPlacement(deps.db, { computerId: d.computerId, ownerUserId: c.userId, expected: d, to: 'STOPPING' });
        return { ok: false, terminated: false, outcome: 'stopping' };
    };

    /**
     * `AwsStopGuard`: no demand cancellation, the fresh row must be exactly the expected RUNNING placement with no job,
     * and the caller's confirmation runs on that fresh row right before `startStop`'s compare-and-swap. Fail closed.
     */
    const guardedStop = async (c: ComputerRef, guard: AwsStopGuard, deployments: Record<string, LifecycleDeployment>): Promise<StopResult> => {
        const p = await ownPlacement(c);
        if (!p || p.provider !== 'aws-ec2') return { ok: false, terminated: false, outcome: 'aws_placement_missing', error: 'aws_placement_missing' };
        const x = guard.expected;
        if (p.state !== 'RUNNING' || p.lifecycleJobId !== null || p.ownerUserId !== x.ownerUserId.toLowerCase() || p.generation !== x.generation
            || p.leaseEpoch !== x.leaseEpoch || p.instanceId !== x.instanceId || p.fenceToken !== x.fenceToken) {
            return { ok: false, terminated: false, outcome: AWS_STOP_GUARD_MISMATCH };
        }
        const deployment = deployments[p.region ?? ''];
        if (!deployment) return { ok: false, terminated: false, outcome: 'region_not_configured', error: 'region_not_configured' };
        let confirmed = false;
        try { confirmed = await guard.confirm(p) === true; } catch { confirmed = false; }
        if (!confirmed) return { ok: false, terminated: false, outcome: AWS_STOP_GUARD_REFUSED };
        return startStop(c, p, deployment);
    };

    /**
     * Retire a STOPPED or RUNNING placement (§6, R11): the lifecycle stops a running
     * instance gracefully (OS shutdown, so the host flushes), terminates it and keeps
     * the data volume for the retention window. Not confirmed until its receipt marks it
     * RETIRED. A refused StartExecution puts it back to the state it came from.
     */
    const startRetire = async (c: ComputerRef, p: Placement, deployment: LifecycleDeployment): Promise<TerminateResult> => {
        if (!p.instanceId || !p.volumeId || !p.fenceToken || !p.instanceType) {
            return { ok: false, terminated: false, outcome: 'aws_placement_incomplete', error: 'aws_placement_incomplete' };
        }
        let work: LifecycleWork;
        try {
            work = buildLifecycleWork(sameGenerationIntent(p, 'retire', deployment, { userData: null, leaseEpoch: p.leaseEpoch }));
        } catch (error) {
            if (!(error instanceof LifecycleIntentInvalidError)) throw error;
            return { ok: false, terminated: false, outcome: 'aws_intent_invalid', error: 'aws_intent_invalid' };
        }
        const retiring = await transitionPlacement(deps.db, {
            computerId: p.computerId, ownerUserId: c.userId, expected: p, to: 'RETIRING',
            fields: { enrollConsumedHash: null, enrollExpiresAt: null, lifecycleJobId: work.intent.jobId, lifecycleDigest: work.digest, lastError: null },
        });
        if (!retiring.ok) return { ok: false, terminated: false, outcome: 'cas_conflict' };
        const r = await launch(c.userId, retiring.placement, work, p.state);
        // Pending counts as underway: the retire job is recorded and may be running.
        if (r !== 'started' && r !== 'pending') return { ok: false, terminated: false, outcome: r === 'invalid' ? 'aws_intent_invalid' : 'aws_lifecycle_start_failed' };
        return { ok: false, terminated: false, outcome: AWS_RETIRING };
    };

    /** Admission reserves a cold boot first, but no execution can start until
     * commit. A pool lease replaces that boot's work in the same transaction. */
    /** Admits a boot. A committed pool adoption's spare REPLENISHMENT is handed back in `after` for the caller to await
     * AFTER it launches that adoption (WARM-118): the planner's work overlaps the lifecycle execution instead of
     * delaying it. Nothing about admission, the durable commit or the job identity changes. */
    const admitBoot = async (request: AdmissionRequest, tier: AwsTier | undefined, e: Env,
        workRef: { get(): LifecycleWork | undefined; set(work: LifecycleWork): void },
        after: { replenish?: () => Promise<void> } = {},
        /** Round 6 R2-2: why there is no pool tier (the caller knows): not STOPPED, or a failed pool-open release. */
        untiered: 'not_stopped' | 'release_failed' = 'not_stopped',
        /** Staging-only retained boot under the pause (aws-stage-retained-boot.ts): cold, no pool host, no demand. */
        retained?: StageRetainedBootExpected) => {
        let own: CapacityDemand | null | undefined;
        // Paid compute policy v1: resolved before the admission lock, never inside it.
        const userHoursExempt = await callerUserHoursExempt(request.userId);
        // Round 6 R2-2: why this boot is not a warm adopt, for its one `aws-open` line (set where the pool path declines).
        let coldReason = 'unknown';
        const result = await reservePoolHostForBoot(deps.db,
            db => runAdmission(db, request, { env: e, now, userHoursExempt, ...(retained ? { stageRetainedBoot: retained } : {}) }),
            async (tx, p) => {
                if (retained) { coldReason = 'retained_boot_allowance'; return null; }
                const cold = workRef.get()!;
                const deployment = cold.intent.deployment;
                coldReason = !isPoolMode(deployment) ? 'not_pool' : !tier ? untiered : tier === 'free' ? 'tier_free'
                    : !POOL_TYPES.includes(p.instanceType as PoolClass['instanceType']) ? 'pool_type' : 'no_spare';
                if (coldReason !== 'no_spare' || !tier) return null;
                if (!deps.pool) throw new LifecycleIntentInvalidError();
                // Recheck under the admission lock, immediately before reserving a host.
                // Missing or uncertain attachment evidence uses the existing cold path.
                if (p.volumeId) {
                    const volume = await deps.describer?.describeVolume?.(p.region!, p.volumeId).catch(() => null);
                    if (!volume || volume.volumeId !== p.volumeId || volume.state !== 'available' || volume.attachments?.length !== 0) {
                        coldReason = 'volume_check';
                        return null;
                    }
                }
                const c: PoolClass = { region: p.region!, zoneId: p.zoneId!, instanceType: p.instanceType as PoolClass['instanceType'], deployment };
                const host = await deps.pool.leasePoolHost(tx, c, p.computerId, poolPriorityForEntitlement(deps.entitlement), now());
                if (!host) return null;
                if (host.state !== 'leased' || host.leasedComputerId !== p.computerId || !host.instanceId
                    || host.region !== c.region || host.zoneId !== c.zoneId || host.instanceType !== c.instanceType) {
                    throw new LifecycleIntentInvalidError();
                }
                const work = deps.pool.buildWork({ ...cold.intent, operation: 'adopt', poolHostId: host.poolHostId,
                    providerInstanceId: host.instanceId, dataVolumeId: p.volumeId,
                    dataVolumeGiB: p.volumeId === null ? dataGiBForNewVolume(tier, deps.entitlement?.planId) : null,
                    userData: null, previousGeneration: null, previousInstanceId: null, previousFenceToken: null,
                });
                workRef.set(work);
                return { instanceId: host.instanceId, lifecycleJobId: work.intent.jobId, lifecycleDigest: work.digest,
                    enrollNonceHash: null, enrollConsumedHash: null, enrollExpiresAt: null, lastError: poolAdoptSource(cold.intent) };
            }, async (tx, p, lock) => {
                // The retained boot keeps the pool's capacity count but not its pause terms, and claims no demand.
                if (isPoolMode(workRef.get()!.intent.deployment))
                    await deps.pool?.validateCapacity?.(tx, p, lock, own ?? null, retained ? { stageRetainedBoot: true } : undefined);
            }, async (tx, p, lock) => {
                const work = workRef.get();
                if (!retained && work && isPoolMode(work.intent.deployment) && deps.pool?.claimDemand)
                    own = await deps.pool.claimDemand(tx, p, lock, { kind: request.kind === 'create' ? 'create' : 'wake',
                        source: request.kind === 'lease' ? request.expected : null, deploymentDigest: demandDeploymentDigest(work.intent.deployment) });
            }).catch(async (error: unknown) => {
                // The paused scheduler never serves a demand: a full region refuses the retained boot, nothing is reserved.
                if (retained && error instanceof PoolCapacityPressure) return { admitted: false as const, reason: 'region_capacity' as const };
                // Capacity alone refused: reserve durable demand (no placement, job, nonce or usage) and keep waiting.
                const cold = workRef.get();
                if (!(error instanceof PoolCapacityPressure) || !deps.pool?.reserveDemand || !cold || !isPoolMode(cold.intent.deployment)) throw error;
                const outcome = await deps.pool.reserveDemand({ kind: request.kind === 'create' ? 'create' : 'wake', userId: request.userId,
                    computerId: error.target.computerId, requestId: newId(), region: error.target.region, zoneId: error.target.zoneId,
                    instanceType: error.target.instanceType, deploymentDigest: demandDeploymentDigest(cold.intent.deployment),
                    source: request.kind === 'lease' ? request.expected : null, userHoursExempt });
                if (typeof outcome === 'object') return { admitted: false as const, reason: 'capacity_attempt_expired' as const, capacityAttemptId: outcome.attemptId };
                return outcome === 'refused' ? { admitted: false as const, reason: 'region_capacity' as const }
                    : { admitted: false as const, reason: 'capacity_waiting' as const };
            });
        const work = workRef.get();
        const warm = result.admitted && work?.intent.operation === 'adopt';
        if (result.admitted) logAwsOpen(request.computerId, warm ? 'warm' : 'cold', warm ? 'adopted' : coldReason);
        else if (result.reason === 'capacity_waiting') logAwsOpen(request.computerId, 'wait', 'capacity');
        else logAwsOpen(request.computerId, 'none', result.reason);
        if (result.admitted && work?.intent.operation === 'adopt') {
            const leasedClass = { region: result.placement.region!, zoneId: result.placement.zoneId!,
                instanceType: result.placement.instanceType as PoolClass['instanceType'] };
            // Planner failure must not discard a committed adopt or enable a cold retry.
            after.replenish = () => deps.pool!.replenish(leasedClass, now()).then(() => undefined,
                () => console.error('[compute.pool] replenish failed after lease'));
        }
        return result;
    };

    return {
        kind: 'aws-ec2',

        async ensure(ctx, c) {
            const cfg = configured();
            if (!cfg.ok) return notReady(cfg.code);
            // Refuse before any write when a later step could not run.
            if (!deps.starter) return notReady('aws_lifecycle_unconfigured');
            const found = await ownPlacement(c);
            if (recoveryMoved(found)) return notReady('computer_starting', true);
            // Settle an existing placement first: a receipt may have landed, or its host idle-stopped itself.
            // An explicit open is the owner's presence: it renews the lease BEFORE the session limits
            // are checked, so only an hour cap (never a lapsed lease) can stop what the owner is opening.
            const reconciled = found && found.provider === 'aws-ec2'
                ? await reconcileOwn(c, found, cfg.deployments, cfg.e, false) : null;
            let placement = reconciled?.placement ?? found;
            if (recoveryMoved(placement)) return notReady('computer_starting', true);
            if (placement && placement.provider === 'aws-ec2' && placement.state === 'RUNNING') {
                placement = await renewLease(c, placement, now());
                const settled = await reconcileOwn(c, placement, cfg.deployments, cfg.e);
                if (settled.limit) return notReady(settled.limit);
                placement = settled.placement;
            }

            if (!placement) {
                if (deps.entitlement === undefined && !deps.tierFor) return notReady('aws_tier_unavailable');
                const enrollUrl = cfg.enrollUrl;
                if (!enrollUrl) return notReady('aws_enrollment_unavailable');
                let tier: AwsTier;
                try {
                    tier = deps.entitlement !== undefined
                        ? tierForEntitlement(deps.entitlement, plusPlanIds(cfg.e))
                        : await deps.tierFor!(c.userId);
                } catch {
                    return notReady('aws_tier_unavailable');
                }
                // Everything the provision's intent needs is known before the insert: an
                // AWS row starts at generation 1, lease epoch 1 (the provision is its first
                // lease; the first wake leases 2, C-3/C-4), and admission names the region.
                // So the intent is built INSIDE the admission transaction, and its job,
                // digest, fence and nonce hash are written by the same insert. An intent
                // the helper would refuse aborts the transaction: no row is ever written
                // without an execution to answer it.
                const computerId = c.computerId.toLowerCase();
                const fsUuid = newId();
                const fenceToken = newId();
                const nonce = issueEnrollmentNonce(now(), randomBytes);
                let work: LifecycleWork | undefined;
                let admitted;
                const afterLaunch: { replenish?: () => Promise<void> } = {};
                try {
                    admitted = await admitBoot(
                        {
                            kind: 'create',
                            userId: c.userId,
                            computerId: c.computerId,
                            tier,
                            fieldsFor: (region) => {
                                const deployment = cfg.deployments[region];
                                if (!deployment) throw new LifecycleIntentInvalidError();
                                const userData = buildEnrollmentUserData({
                                    computerId, volumeId: null, fsUuid, generation: 1, leaseEpoch: 1, nonce: nonce.nonce, provision: true, enrollUrl,
                                });
                                work = buildLifecycleWork({
                                    schemaVersion: 1, jobId: newId(), computerId, revision: 1, operation: 'provision', targetGeneration: 1, fenceToken,
                                    providerInstanceId: null, dataVolumeId: null, previousGeneration: null, previousInstanceId: null, previousFenceToken: null,
                                    deployment, instanceType: instanceTypeForTier(tier), dataVolumeGiB: dataGiBForNewVolume(tier, deps.entitlement?.planId), leaseEpoch: 1, userData,
                                });
                                return {
                                    zoneId: deployment.zoneId, fsUuid, fenceToken,
                                    enrollNonceHash: nonce.nonceHash, enrollExpiresAt: nonce.expiresAt, enrollConsumedHash: null,
                                    lifecycleJobId: work.intent.jobId, lifecycleDigest: work.digest,
                                    // The provision is the first lease: it has a deadline like every wake.
                                    leaseUntil: new Date(now().getTime() + leaseSeconds * 1000),
                                };
                            },
                        },
                        tier, cfg.e, { get: () => work, set: value => { work = value; } }, afterLaunch,
                    );
                } catch (error) {
                    if (error instanceof LifecycleIntentInvalidError || error instanceof EnrollmentUserDataError) return notReady('aws_intent_invalid');
                    throw error;
                }
                try {
                    if (!admitted.admitted && admitted.reason === 'capacity_attempt_expired') return attemptExpired(admitted.capacityAttemptId);
                    if (!admitted.admitted) return admitted.reason === 'capacity_waiting' ? notReady('computer_starting', true)
                        : capacityRefusal(admitted.reason, cfg.deployments, cfg.e);
                    const p = admitted.placement;
                    // The row must be exactly what the intent was built for (generation 1, epoch 1).
                    if (!work || p.generation !== 1 || p.leaseEpoch !== work.intent.leaseEpoch || p.lifecycleJobId !== work.intent.jobId) {
                        await transitionPlacement(deps.db, { computerId: p.computerId, ownerUserId: c.userId, expected: p, to: 'UNCONFIRMED' });
                        return notReady('aws_intent_invalid');
                    }
                    const r = await launch(c.userId, p, work, 'UNCONFIRMED');
                    return r === 'started' || r === 'pending'
                        ? notReady('computer_starting', true)
                        : notReady(r === 'invalid' ? 'aws_intent_invalid' : 'aws_lifecycle_start_failed');
                } finally {
                    // WARM-118: the committed adoption is already launched (or refused); replenish now, overlapping it.
                    await afterLaunch.replenish?.();
                }
            }

            if (placement.provider !== 'aws-ec2') return notReady('provider_mismatch');
            let resizeTo: Exclude<AwsTier, 'free'> | undefined;
            let openTier: AwsTier | undefined;
            if (placement.state === 'RUNNING' || placement.state === 'STOPPED' ||
                (placement.state === 'UNCONFIRMED' && placement.lastError === ENROLLMENT_FAILED)) {
                // Resolve the current paid plan on every open, including legacy callers
                // whose tier source is lazy. Missing/free entitlements do not resize AWS.
                try {
                    const tier = deps.entitlement !== undefined
                        ? tierForEntitlement(deps.entitlement, plusPlanIds(cfg.e))
                        : await deps.tierFor?.(c.userId);
                    openTier = tier;
                    if (tier && tier !== 'free' && instanceTypeForTier(tier) !== placement.instanceType) resizeTo = tier;
                } catch {
                    return notReady('aws_tier_unavailable');
                }
            }
            switch (placement.state) {
                case 'RUNNING':
                    // A size preference applies to the next session, not a refresh or app open.
                    // Retain this session's hardware and billing epoch until normal Stop.
                    return { ok: true };
                case 'UNCONFIRMED':
                case 'STOPPED': {
                    if (await isStalledPoolAdoptPending(deps, placement)) return notReady('computer_starting', true);
                    if (placement.state === 'UNCONFIRMED' && placement.lastError !== ENROLLMENT_FAILED) {
                        if (placement.lastError?.startsWith('capacity:')) return notReady('capacity_unavailable', false, placement.lastError);
                        if (await isAdoptRecoveryStarting(placement)) return notReady('computer_starting', true);
                        return notReady('computer_recovering');
                    }
                    if (!placement.instanceId || !placement.volumeId || !placement.instanceType || !placement.region || !placement.fsUuid || !placement.fenceToken) {
                        return notReady('aws_placement_incomplete');
                    }
                    const enrollUrl = cfg.enrollUrl;
                    if (!enrollUrl) return notReady('aws_enrollment_unavailable');
                    // Region is sticky: the deployment is the placement's own region, never another.
                    const deployment = cfg.deployments[placement.region];
                    if (!deployment) return notReady('region_not_configured');
                    // A volume opens only on the lower it last booted on: any other host's guard refuses it
                    // (`lower_digest_mismatch`) after a pool host or a new instance is spent, and every later open
                    // repeats that. Only an operator rebase moves a volume to this deployment's lower, so an older or
                    // never-recorded lower is refused here, before any lease, release, admission or start.
                    if (deployment.lowerImageDigest && await readRecordedLowerDigest(deps.db, placement.computerId) !== deployment.lowerImageDigest) {
                        logAwsOpen(c.computerId, 'none', 'rebase_required');
                        return notReady('computer_rebase_required');
                    }
                    // Round 6 R2-3: a paid plan whose new period's grant has not landed reads as Free for a moment. Never
                    // boot it as the Free hold (cold, at the hold size): wait, so the next ask opens on the paid tier.
                    // Unknown is not pending: a failed billing read keeps today's open, never an endless wait.
                    if (openTier === 'free' && await grantPending(c.userId).catch(() => false)) {
                        logAwsOpen(c.computerId, 'wait', 'grant_pending');
                        return notReady('computer_starting', true);
                    }
                    // A lost instance (INSTANCE_LOST: EC2 terminated it) can only come back as a REPLACE onto its volume.
                    const replace = resizeTo !== undefined || placement.lastError === ENROLLMENT_FAILED || placement.lastError === INSTANCE_LOST || cfg.wakeMode === 'replace' || isPoolMode(deployment) || placement.lastError === POOL_RELEASED;
                    const instanceType = resizeTo ? instanceTypeForTier(resizeTo) : placement.instanceType;
                    // Staging-only, under the operations pause (aws-stage-retained-boot.ts): the named owner's own first-party
                    // open of the named STOPPED computer, at its own size on its retained volume. In pool mode only a released
                    // volume qualifies (no pool-open release first). Admission re-proves it all under its lock.
                    const retained: StageRetainedBootExpected | undefined = ctx.stageRetainedBootOpen === true
                        && openTier !== undefined && resizeTo === undefined && !!deployment.lowerImageDigest
                        && (!isPoolMode(deployment) || placement.lastError === POOL_RELEASED)
                        && stageRetainedBootStopped(readStageRetainedBootAllowance(cfg.e), c.userId, placement)
                        ? { volumeId: placement.volumeId, instanceType: placement.instanceType, lowerImageDigest: deployment.lowerImageDigest! } : undefined;
                    let poolTier = placement.state === 'STOPPED' && !retained ? openTier : undefined;
                    if (placement.lastError === POOL_OPEN_RELEASE_FAILED) poolTier = undefined;
                    if (isPoolMode(deployment) && poolTier && poolTier !== 'free' && POOL_TYPES.includes(instanceType as PoolClass['instanceType'])) {
                        if (!deps.pool) return notReady('aws_intent_invalid');
                        const volume = await deps.describer?.describeVolume?.(placement.region, placement.volumeId).catch(() => null);
                        if (volume?.volumeId === placement.volumeId && volume.attachments?.some(a => a.instanceId === placement.instanceId)) {
                            const source = await deps.describer?.describeForEnrollment(placement.region, placement.instanceId).catch(() => null);
                            if (source?.instanceId === placement.instanceId && source.state !== 'terminated') {
                                const work = sessionEndWork(placement, deployment, newId(), deps.pool);
                                logAwsOpen(c.computerId, 'wait', 'volume_attached');
                                const reserved = await writePoolOpen(deps.db, placement, 'STOPPING', {
                                    lifecycleJobId: work.intent.jobId, lifecycleDigest: work.digest, lastError: POOL_OPEN_RELEASE,
                                    enrollNonceHash: null, enrollConsumedHash: null, enrollExpiresAt: null,
                                });
                                if (!reserved.ok) return notReady('computer_starting', true);
                                const outcome = await startLifecycleJob(deps.starter, placement.region, work, deps.sleep);
                                if (outcome === 'refused') {
                                    await failPoolOpenRelease(reconcileDeps(), reserved.placement);
                                    // The next poll follows the cold path with the original source identity.
                                } else if (outcome === 'unknown') {
                                    await markLifecycleStartUnknown(deps.db, { computerId: placement.computerId,
                                        ownerUserId: c.userId, expected: reserved.placement, undo: 'STOPPED' });
                                }
                                return notReady('computer_starting', true);
                            }
                        }
                    }
                    // The lease's compare-and-swap moves the epoch (and, for a replace, the
                    // generation) by exactly one, so this boot's intent is fully known BEFORE
                    // the lease and its job, digest, fence and nonce hash are written by that
                    // same statement. A lost race fails the CAS and nothing is started.
                    const leaseEpoch = placement.leaseEpoch + 1;
                    const generation = placement.generation + (replace ? 1 : 0);
                    const nonce = issueEnrollmentNonce(now(), randomBytes);
                    const fenceToken = replace ? newId() : placement.fenceToken;
                    let work: LifecycleWork;
                    try {
                        const userData = buildEnrollmentUserData({
                            computerId: placement.computerId, volumeId: placement.volumeId, fsUuid: placement.fsUuid, generation, leaseEpoch,
                            nonce: nonce.nonce, provision: false, enrollUrl,
                        });
                        work = buildLifecycleWork(
                            replace
                                ? replaceIntent(placement, deployment, { fenceToken, leaseEpoch, userData, instanceType })
                                : sameGenerationIntent(placement, 'start', deployment, { userData, leaseEpoch }),
                        );
                    } catch (error) {
                        if (error instanceof LifecycleIntentInvalidError || error instanceof EnrollmentUserDataError) return notReady('aws_intent_invalid');
                        throw error;
                    }
                    let leased;
                    const afterLaunch: { replenish?: () => Promise<void> } = {};
                    try {
                        leased = await admitBoot(
                            {
                                kind: 'lease',
                                userId: c.userId,
                                computerId: c.computerId,
                                expected: { generation: placement.generation, leaseEpoch: placement.leaseEpoch },
                                leaseUntil: new Date(now().getTime() + leaseSeconds * 1000),
                                replace,
                                resizeTo,
                                fields: {
                                    fenceToken,
                                    enrollNonceHash: nonce.nonceHash,
                                    enrollExpiresAt: nonce.expiresAt,
                                    enrollConsumedHash: null, // the previous epoch's proof never outlives it
                                    lifecycleJobId: work.intent.jobId,
                                    lifecycleDigest: work.digest,
                                    lastError: null,
                                },
                            },
                            poolTier, cfg.e, { get: () => work, set: value => { work = value; } }, afterLaunch,
                            placement.state === 'STOPPED' && placement.lastError === POOL_OPEN_RELEASE_FAILED ? 'release_failed' : 'not_stopped',
                            retained,
                        );
                    } catch (error) {
                        if (error instanceof LifecycleIntentInvalidError) return notReady('aws_intent_invalid');
                        throw error;
                    }
                    try {
                        if (!leased.admitted && leased.reason === 'capacity_waiting') return notReady('computer_starting', true);
                        if (!leased.admitted && leased.reason === 'capacity_attempt_expired') return attemptExpired(leased.capacityAttemptId);
                        // A lost lease CAS is another tab or the server's switch winning the same wake:
                        // only one host boots, and this caller keeps waiting on it (never "Something went wrong").
                        if (!leased.admitted) return leased.reason === 'cas_conflict'
                            ? notReady('computer_starting', true, resizeTo ? 'cas_conflict' : 'computer_starting')
                            : capacityRefusal(leased.reason, cfg.deployments, cfg.e);
                        const p = leased.placement;
                        // A replace cannot be undone by compare-and-swap (the generation already moved):
                        // a refused StartExecution leaves it for recovery (UNCONFIRMED). A start-in-place
                        // only moved the epoch, which a later wake simply raises again: back to STOPPED.
                        const undo: PlacementState = replace ? 'UNCONFIRMED' : 'STOPPED';
                        if (p.generation !== generation || p.leaseEpoch !== leaseEpoch || p.lifecycleJobId !== work.intent.jobId || p.instanceType !== instanceType) {
                            await transitionPlacement(deps.db, { computerId: p.computerId, ownerUserId: c.userId, expected: p, to: 'UNCONFIRMED' });
                            return notReady('aws_intent_invalid');
                        }
                        const r = await launch(c.userId, p, work, undo);
                        if (resizeTo && (r === 'started' || r === 'pending')) await recordComputeMeter(() => deps.meter?.stopped({
                            userId: p.ownerUserId, computerId: p.computerId, endedAt: now(), reason: 'resize',
                        }));
                        // Pending: the boot may be running; it stays LEASED with its job for the receipt path.
                        if (r === 'pending') return { ...notReady('computer_starting', true), ...(replace ? { computeLaunching: true } : {}) };
                        if (r !== 'started') return notReady(r === 'invalid' ? 'aws_intent_invalid' : 'aws_lifecycle_start_failed');
                        await transitionPlacement(deps.db, { computerId: p.computerId, ownerUserId: c.userId, expected: p, to: 'STARTING' });
                        return { ...notReady('computer_starting', true), ...(replace ? { computeLaunching: true } : {}) };
                    } finally {
                        // WARM-118: the committed adoption is already launched (or refused); replenish now, overlapping it.
                        await afterLaunch.replenish?.();
                    }
                }
                default: {
                    if (isPoolOpenRelease(placement) || isPoolReleaseRecovering(placement) || await isAdoptRecoveryStarting(placement)) return notReady('computer_starting', true);
                    // The refused host is being ended (aws-receipts.ts `retireUnenrolledHost`); it lands STOPPED, then this open replaces.
                    if (isEnrollmentHostRetire(placement)) return notReady('computer_stopping', true);
                    const state = AWS_STATE_FOR[placement.state];
                    if (state === 'starting') return { ...notReady('computer_starting', true), ...(reconciled?.computeLaunching ? { computeLaunching: true } : {}) };
                    if (state === 'stopping') return notReady('computer_stopping', true);
                    return notReady(placement.state === 'RECOVERING' ? 'computer_recovering' : 'computer_unavailable');
                }
            }
        },

        async status(_ctx, c) {
            const cfg = configured();
            if (!cfg.ok) return { ok: false, error: cfg.code };
            let p = await ownPlacement(c);
            if (!p || p.provider !== 'aws-ec2') return { ok: false, error: 'aws_placement_missing' };
            // A status poll is not presence: it renews nothing, and a lapsed lease or a reached cap stops here.
            const settled = await reconcileOwn(c, p, cfg.deployments, cfg.e);
            p = settled.placement;
            const state = isPoolOpenRelease(p) || isPoolReleaseRecovering(p) || await isAdoptRecoveryStarting(p)
                || await isStalledPoolAdoptPending(deps, p) ? 'starting' : isEnrollmentHostRetire(p) ? 'stopping' : AWS_STATE_FOR[p.state];
            // Round 5 D2: a failed pool release being healed (release-heal.ts); present only when there is one. Only a
            // pool-mode deployment heals one (reconcilePoolReleaseRecovery), so elsewhere the stop fails fast as before.
            const healer = cfg.deployments[p.region ?? ''];
            const releaseHeal = healer && isPoolMode(healer) ? releaseHealOf(p) : null;
            return { ok: state !== 'error', ...(state === 'error' ? { error: `placement_${p.state.toLowerCase()}` } : {}), state, placementState: p.state, region: p.region, ...(settled.computeLaunching ? { computeLaunching: true } : {}),
                ...(releaseHeal ? { releaseHeal } : {}) };
        },

        async stop(_ctx, c): Promise<StopResult> {
            const cfg = configured();
            if (!cfg.ok) return { ok: false, terminated: false, outcome: cfg.code, error: cfg.code };
            if (!deps.starter) return { ok: false, terminated: false, outcome: 'aws_lifecycle_unconfigured', error: 'aws_lifecycle_unconfigured' };
            if (deps.stopGuard) return guardedStop(c, deps.stopGuard, cfg.deployments);
            // A stop cancels the owner's pending capacity demand before any already-stopped answer. The placement is read only
            // AFTER the cancellation's locks: one admitted concurrently is stopped on its own terms, never reported stopped.
            const cancelled = await cancelComputerDemand(deps.db, c.computerId, c.userId);
            const p = await ownPlacement(c);
            if (!p && cancelled) return { ok: true, terminated: false, outcome: 'already_stopped' };
            if (!p || p.provider !== 'aws-ec2') return { ok: false, terminated: false, outcome: 'aws_placement_missing', error: 'aws_placement_missing' };
            if (p.state === 'STOPPED') return { ok: true, terminated: false, outcome: 'already_stopped' };
            if (p.state !== 'RUNNING') return { ok: false, terminated: false, outcome: `placement_${p.state.toLowerCase()}` };
            const deployment = cfg.deployments[p.region ?? ''];
            if (!deployment) return { ok: false, terminated: false, outcome: 'region_not_configured', error: 'region_not_configured' };
            return startStop(c, p, deployment);
        },

        /**
         * The shell's activity heartbeat (`reportActivity`, every minute while the owner
         * is PRESENT: tab visible and focused). It is the control plane's lease renewal
         * source (GW-3: the host edge never renews leases): fresh presence renews the
         * lease, then the session limits are enforced, so an owner over the hour cap is
         * stopped within a beat. A release beat or stale presence renews nothing. The
         * host's own idle stop (600 s without gateway presence) is unchanged.
         */
        async activity(_ctx, c, s): Promise<ActivityResult> {
            const presenceAt = new Date(now().getTime() - s.lastInputAgoMs);
            const cfg = configured();
            if (!cfg.ok) return { ok: false, error: cfg.code };
            const found = await ownPlacement(c);
            if (!found || found.provider !== 'aws-ec2') return { ok: false, error: 'aws_placement_missing' };
            let p = (await reconcileOwn(c, found, cfg.deployments, cfg.e, false)).placement;
            if (p.state !== 'RUNNING') return { ok: false, error: `placement_${p.state.toLowerCase()}` };
            p = await renewLease(c, p, presenceAt);
            const { limit, placement: current } = await reconcileOwn(c, p, cfg.deployments, cfg.e);
            if (limit) return { ok: false, error: limit };
            if (current.state !== 'RUNNING') return { ok: false, error: `placement_${current.state.toLowerCase()}` };
            // Only accepted fresh owner presence observes an active billing epoch.
            // A release/stale beat must not make an unattended session look active.
            if (s.lastInputAgoMs < AWS_PRESENCE_FRESH_MS) {
                await recordComputeMeter(() => deps.meter?.heartbeat({
                    ...c, at: presenceAt,
                }));
            }
            return { ok: true };
        },
        restart: (ctx, c) => requestAwsRestart(deps.db, c, ctx.correlationId, env()),
        /**
         * computer.delete (§6, R11). ok only once nothing can still run: no placement
         * (never provisioned), or the placement RETIRED (instance terminated, volume
         * kept for the retention window). A RUNNING or STOPPED computer starts its
         * retire job here. `AWS_RETIREMENT_UNDERWAY` outcomes say a lifecycle job that
         * ends the instance is durably recorded on the placement: the delete may then
         * soft-delete, and the background reconcile (aws-receipts.ts
         * `reconcileDeletedAwsComputers`, run by the sandbox-reap cron) drives it to
         * RETIRED. An UNCONFIRMED/RECOVERING placement (a failed provision, a failed
         * job) is settled for the delete (`settleUnconfirmedAwsPlacement`): released when
         * EC2 shows it owns nothing (ok), or retired with a recorded job (retiring).
         * Every other state answers not-ready and the delete is refused.
         */
        async terminate(_ctx, c): Promise<TerminateResult> {
            const cfg = configured();
            if (!cfg.ok) return { ok: false, terminated: false, outcome: cfg.code, error: cfg.code };
            const found = await ownPlacement(c);
            if (!found) return { ok: true, terminated: true, outcome: 'no_placement' };
            if (found.provider !== 'aws-ec2') return { ok: false, terminated: false, outcome: 'provider_mismatch', error: 'provider_mismatch' };
            // A delete retires whatever the lease says: no session-limit stop first.
            const p = (await reconcileOwn(c, found, cfg.deployments, cfg.e, false)).placement;
            if (p.state === 'RETIRED' || p.state === 'PURGE_ELIGIBLE') return { ok: true, terminated: true, outcome: 'retired' };
            if (p.state === 'RUNNING' || p.state === 'STOPPED') {
                if (!deps.starter) return { ok: false, terminated: false, outcome: 'aws_lifecycle_unconfigured', error: 'aws_lifecycle_unconfigured' };
                const deployment = cfg.deployments[p.region ?? ''];
                if (!deployment) return { ok: false, terminated: false, outcome: 'region_not_configured', error: 'region_not_configured' };
                return startRetire(c, p, deployment);
            }
            if (p.state === 'UNCONFIRMED' || p.state === 'RECOVERING') {
                // Never soft-delete while an instance could still run with no job recorded:
                // released only on EC2's word that nothing exists, else a recorded retire job.
                const settled = await settleUnconfirmedAwsPlacement(reconcileDeps(), p, cfg.deployments[p.region ?? '']);
                if (settled === 'released') return { ok: true, terminated: true, outcome: 'released' };
                if (settled === 'retire_started') return { ok: false, terminated: false, outcome: AWS_RETIRING };
                return { ok: false, terminated: false, outcome: 'computer_recovering' };
            }
            const state = AWS_STATE_FOR[p.state];
            if (p.state === 'RETIRING' && p.lifecycleJobId) return { ok: false, terminated: false, outcome: AWS_RETIRING };
            // A recorded stop: once its receipt lands STOPPED, the reconcile retires a deleted computer.
            if ((p.state === 'DRAINING' || p.state === 'STOPPING') && p.lifecycleJobId) return { ok: false, terminated: false, outcome: AWS_RETIRE_AFTER_STOP };
            if (state === 'starting') return { ok: false, terminated: false, outcome: 'computer_starting' };
            if (state === 'stopping') return { ok: false, terminated: false, outcome: 'stopping' };
            return { ok: false, terminated: false, outcome: 'computer_unavailable' };
        },
    };
}
