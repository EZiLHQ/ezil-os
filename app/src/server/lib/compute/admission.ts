/**
 * AWS admission (docs/AWS-COMPUTERS.md C-3 "Leasing and admission", §4, R9).
 *
 * One READ COMMITTED transaction:
 *   1. `withAdmission` — opens the transaction; the global advisory lock is
 *      its FIRST statement, and READ COMMITTED is asserted in that statement.
 *   2. `readAdmissionCounters` — the target computer's owner, running count, the user's other AWS
 *      computers, duplicate placements, this month's usage totals.
 *   3. `decideAdmission` — pure, below.
 *   4. On admit: `mintAdmissionTicket`, then `leasePlacement` (STOPPED → LEASED,
 *      lease_epoch + 1, by CAS) or `createAwsPlacement` with that ticket. All
 *      live in `placement.ts`, the only writer; neither runs on the lock alone.
 *
 * A disabled or invalid configuration refuses BEFORE any statement, so with
 * AWS off this module never touches the (not yet created) tables.
 */

import {
    type PlacementExecutor,
    withAdmission,
    ENROLLMENT_FAILED,
    createAwsPlacement,
    ImageJobConflictError,
    leasePlacement,
    lockComputerUnderAdmission,
    mintAdmissionTicket,
    peekAdmissionCounters,
    readAdmissionCounters,
    readPlacement,
    RUNNING_CLASS_STATES,
    type AdmissionCounters,
    type Placement,
    type PlacementDb,
    type PlacementFields,
} from './placement';
import { AWS_REGION_PATTERN, instanceTypeForTier, instanceVcpu, isAwsTier, readAwsAdmissionConfig, type AwsAdmissionConfig, type AwsTier, type Env } from './aws-config';
import { createProviderReverseStore, REVERSE_MOVE_MAX_ACTIVE } from './provider-reverse-store';
import { logStageRetainedBoot, stageRetainedBootHolds, type StageRetainedBootExpected } from './aws-stage-retained-boot';
import { BYTES_PER_GB, usageFor, utcMonthStart } from './usage';

export type AdmissionRefusal =
    | 'aws_disabled'
    | 'aws_config_invalid'
    | 'computer_not_owned'
    | 'computer_deleted'
    | 'kill_switch'
    | 'duplicate_placement'
    | 'max_running'
    | 'user_has_aws_computer'
    | 'user_hours_cap'
    | 'global_hours_cap'
    | 'user_egress_cap'
    | 'global_egress_cap'
    | 'aws_tier_invalid'
    | 'region_not_configured'
    | 'region_capacity';

/**
 * Where the computer lives. `create`: pick the first configured region with
 * room. `lease`: the placement's own region (sticky; C-1/R1), which must
 * still be configured and have room. Never another region.
 */
export type RegionPlan = { kind: 'create' } | { kind: 'lease'; region: string | null };

export type AdmissionDecision = { admit: true; region?: string } | { admit: false; reason: AdmissionRefusal; reasons: AdmissionRefusal[] };

/**
 * Exact running vCPU, as `readAdmissionCounters` supplies it. An absent region
 * has no running computers. Unplaced rows count against every region. Missing
 * vCPU data falls back to counts times 8; missing regional data uses the global
 * upper bound, so a pure caller never over-admits.
 */
export type RegionalCounters = {
    runningByRegion?: Readonly<Record<string, number>>;
    runningUnplaced?: number;
    runningVcpu?: number;
    runningVcpuByRegion?: Readonly<Record<string, number>>;
    runningVcpuUnplaced?: number;
};

function regionRunningVcpu(counters: { runningCount: number } & RegionalCounters, region: string): number {
    const regional = counters.runningVcpuByRegion ?? counters.runningByRegion;
    if (regional === undefined) return counters.runningVcpu ?? counters.runningCount * 8;
    const exact = Object.prototype.hasOwnProperty.call(regional, region) ? regional[region]! : 0;
    return exact * (counters.runningVcpuByRegion === undefined ? 8 : 1)
        + (counters.runningVcpuUnplaced ?? (counters.runningUnplaced ?? 0) * 8);
}

/**
 * Pure. Refusals in a fixed priority order; `reason` is the first and
 * `reasons` all of them. A launch must fit the vCPU budget; reaching a monthly
 * usage cap refuses.
 */
export function decideAdmission(input: {
    config: AwsAdmissionConfig;
    counters: Pick<AdmissionCounters, 'targetOwnerId' | 'targetPlacementOwnerId' | 'targetDeleted' | 'targetForeignUsage' | 'runningCount' | 'userOtherAwsComputers' | 'duplicates' | 'usage'> &
        RegionalCounters;
    userId: string;
    now: Date;
    /** Omitted only by callers that decide no placement (pure cap checks). */
    region?: RegionPlan;
    /** Type being launched; omitted/unknown counts as 8 vCPU. */
    instanceType?: string | null;
    /**
     * Paid compute policy v1 (`paid-compute-policy.ts`): the owner holds a verified active Standard/Premium plan, so the
     * per-person monthly hour cap does not apply. Every other check, the fleet-wide hour cap included, still does.
     */
    userHoursExempt?: boolean;
}): AdmissionDecision {
    const { config, counters } = input;
    if (!config.enabled) return { admit: false, reason: config.reason, reasons: [config.reason] };
    const { caps } = config;
    const requestedVcpu = instanceVcpu(input.instanceType);
    const usage = usageFor(counters.usage, input.userId);
    const reasons: AdmissionRefusal[] = [];
    // The caller's pair is re-checked here: caps are per user, so admitting
    // for a computer the user does not own would bypass them.
    // The placement's owner_user_id is authoritative (C-2). ezil_computers is
    // user-writable, so its row is only a precondition; usage metered to
    // anyone else means the computer changed hands.
    const caller = input.userId.toLowerCase();
    if (
        (counters.targetPlacementOwnerId !== null && counters.targetPlacementOwnerId.toLowerCase() !== caller) ||
        counters.targetOwnerId === null ||
        counters.targetOwnerId.toLowerCase() !== input.userId.toLowerCase() ||
        counters.targetForeignUsage > 0
    ) {
        reasons.push('computer_not_owned');
    }
    if (counters.targetDeleted) reasons.push('computer_deleted');
    if (config.killSwitch) reasons.push('kill_switch');
    if (counters.duplicates.length > 0) reasons.push('duplicate_placement');
    if ((counters.runningVcpu ?? counters.runningCount * 8) + requestedVcpu > caps.maxRunning * 2) reasons.push('max_running');
    if (counters.userOtherAwsComputers >= 1) reasons.push('user_has_aws_computer');
    if (!input.userHoursExempt && usage.user.weightedSeconds >= caps.userMonthlyHours * 3_600) reasons.push('user_hours_cap');
    if (usage.global.weightedSeconds >= caps.globalMonthlyHours * 3_600) reasons.push('global_hours_cap');
    if (usage.user.egressBytes >= caps.userMonthlyEgressGb * BYTES_PER_GB) reasons.push('user_egress_cap');
    if (usage.global.egressBytes >= caps.globalMonthlyEgressGb * BYTES_PER_GB) reasons.push('global_egress_cap');
    let region: string | undefined;
    if (input.region?.kind === 'create') {
        region = config.regions.find((r) => regionRunningVcpu(counters, r.name) + requestedVcpu <= r.maxRunning * 2)?.name;
        if (region === undefined) reasons.push('region_capacity');
    } else if (input.region?.kind === 'lease') {
        const home = input.region.region;
        const configured = home === null ? undefined : config.regions.find((r) => r.name === home);
        if (configured === undefined) reasons.push('region_not_configured');
        else if (regionRunningVcpu(counters, configured.name) + requestedVcpu > configured.maxRunning * 2) reasons.push('region_capacity');
        else region = configured.name;
    }
    if (reasons.length > 0) return { admit: false, reason: reasons[0]!, reasons };
    return region === undefined ? { admit: true } : { admit: true, region };
}

export type AdmissionRequest =
    /** `userId` is the AUTHENTICATED session user; on create it becomes `owner_user_id`. */
    | {
          kind: 'lease';
          userId: string;
          computerId: string;
          expected: { generation: number; leaseEpoch: number };
          leaseUntil: Date;
          replace?: boolean;
          /** A paid plan change always replaces; admission reserves the new tier's vCPU. */
          resizeTo?: Exclude<AwsTier, 'free'>;
          /** Recorded in the lease's own compare-and-swap (this boot's job, fence and enrollment nonce hash). */
          fields?: PlacementFields;
      }
    /**
     * `tier` sizes the computer (`AWS_TIERS`); admission, not the caller,
     * chooses its region, so `fields.region` / `fields.instanceType` are ignored.
     */
    | {
          kind: 'create';
          userId: string;
          computerId: string;
          tier: AwsTier;
          fields?: PlacementFields;
          /**
           * Fields that depend on the region admission chose (the provision's job,
           * digest and zone), computed inside the admission transaction once the
           * region is known. Throwing aborts the transaction: nothing is written.
           */
          fieldsFor?: (region: string) => PlacementFields;
      };

export type AdmissionOutcome =
    | { admitted: true; placement: Placement }
    | { admitted: false; reason: AdmissionRefusal | ExportBootRefusal | 'cas_conflict' | 'placement_exists' | 'capacity_waiting'; reasons?: AdmissionRefusal[] };
/**
 * `admitExportBoot` only (REVERSE-MOVE-CONTRACT §5.1.1): `move_capacity` is the fleet's reverse-move cap (a wait, like
 * `max_running`); `region_missing` is this placement's own null or invalid region (permanent for the computer).
 */
export type ExportBootRefusal = 'move_capacity' | 'region_missing';

export interface AdmissionDeps {
    env?: Env;
    now?: () => Date;
    /** Paid compute policy v1: resolved by the caller from billing BEFORE the admission lock; absent = not exempt. */
    userHoursExempt?: boolean;
    /**
     * Staging-only retained boot (aws-stage-retained-boot.ts), a plain lease only: what the first-party open saw. Re-proved
     * under the lock (`stageRetainedBootHolds`); when it holds, the `kill_switch` reason alone is not a refusal.
     */
    stageRetainedBoot?: StageRetainedBootExpected;
}

/**
 * Would admission admit a NEW aws-ec2 computer for this user right now? Read-only and
 * unlocked (`peekAdmissionCounters`), the same rules as `runAdmission` for a create
 * (config enabled, kill switch, ownership, running caps per region, one AWS computer
 * per user, monthly caps). Used to keep a canary computer on Cloudflare instead of
 * routing it to AWS only to be refused. Not a reservation: admission re-decides
 * under its lock, and a lost race refuses as before (no row written).
 */
export async function precheckAdmission(
    db: PlacementExecutor,
    input: { userId: string; computerId: string; tier?: AwsTier; env?: Env; now?: Date; userHoursExempt?: boolean },
): Promise<AdmissionDecision> {
    const config = readAwsAdmissionConfig(input.env ?? process.env);
    if (!config.enabled) return { admit: false, reason: config.reason, reasons: [config.reason] };
    const now = input.now ?? new Date();
    const counters = await peekAdmissionCounters(db, { userId: input.userId, computerId: input.computerId, monthStart: utcMonthStart(now), now });
    return decideAdmission({ config, counters, userId: input.userId, now, region: { kind: 'create' }, instanceType: instanceTypeForTier(input.tier ?? 'free'),
        userHoursExempt: input.userHoursExempt });
}

/**
 * A placement that is replaced (resize, enrollment recovery) or stopped before its next boot
 * (round-3 switch preflight) frees its own running slot: count only the new type, never both.
 */
export function releaseOwnSlot(counters: AdmissionCounters, placement: Pick<Placement, 'region' | 'instanceType'>): void {
    if (!placement.region) return;
    counters.runningCount = Math.max(0, counters.runningCount - 1);
    const reusedVcpu = instanceVcpu(placement.instanceType);
    counters.runningVcpu = Math.max(0, counters.runningVcpu - reusedVcpu);
    counters.runningVcpuByRegion = {
        ...counters.runningVcpuByRegion,
        [placement.region]: Math.max(0, (counters.runningVcpuByRegion[placement.region] ?? 0) - reusedVcpu),
    };
    counters.runningByRegion = {
        ...counters.runningByRegion,
        [placement.region]: Math.max(0, (counters.runningByRegion[placement.region] ?? 0) - 1),
    };
}

/**
 * Round 3 switch preflight: would admission lease this RUNNING computer again on
 * `instanceType` once it is stopped? Read-only and unlocked (`peekAdmissionCounters`), the
 * same counters and `decideAdmission` rules as `runAdmission`, with the computer's own slot
 * released. Not a reservation: the wake re-decides under the admission lock.
 */
export async function admissionDryRun(
    db: PlacementExecutor,
    input: { userId: string; placement: Placement; instanceType: string; env?: Env; now?: Date; userHoursExempt?: boolean },
): Promise<AdmissionDecision> {
    const config = readAwsAdmissionConfig(input.env ?? process.env);
    if (!config.enabled) return { admit: false, reason: config.reason, reasons: [config.reason] };
    const now = input.now ?? new Date();
    const counters = await peekAdmissionCounters(db, { userId: input.userId, computerId: input.placement.computerId, monthStart: utcMonthStart(now), now });
    if (input.placement.provider === 'aws-ec2' && RUNNING_CLASS_STATES.includes(input.placement.state)) releaseOwnSlot(counters, input.placement);
    return decideAdmission({ config, counters, userId: input.userId, now, region: { kind: 'lease', region: input.placement.region }, instanceType: input.instanceType,
        userHoursExempt: input.userHoursExempt });
}

export async function runAdmission(db: PlacementDb, request: AdmissionRequest, deps: AdmissionDeps = {}): Promise<AdmissionOutcome> {
    const config = readAwsAdmissionConfig(deps.env ?? process.env);
    if (!config.enabled) return { admitted: false, reason: config.reason, reasons: [config.reason] };
    const now = (deps.now ?? (() => new Date()))();

    // An unknown tier refuses before any statement: never a default size.
    const requestedTier = request.kind === 'create' ? request.tier : request.resizeTo;
    if ((request.kind === 'create' || requestedTier !== undefined) &&
        (!isAwsTier(requestedTier) || (request.kind === 'lease' && requestedTier === 'free'))) {
        return { admitted: false, reason: 'aws_tier_invalid', reasons: ['aws_tier_invalid'] };
    }

    return withAdmission(db, async (tx, lock) => {
        const counters = await readAdmissionCounters(tx, lock, {
            userId: request.userId,
            computerId: request.computerId,
            monthStart: utcMonthStart(now),
            now,
        });
        // The lease's region is the placement's own, read inside this transaction
        // after the lock: never caller-supplied.
        const placement = request.kind === 'lease' ? (await readPlacement(tx, request.computerId)).record : null;
        if (request.kind === 'lease' && placement &&
            (placement.generation !== request.expected.generation || placement.leaseEpoch !== request.expected.leaseEpoch)) {
            return { admitted: false, reason: 'cas_conflict' };
        }
        const replace = request.kind === 'lease' && (request.replace || request.resizeTo !== undefined);
        const region: RegionPlan =
            request.kind === 'create' ? { kind: 'create' } : { kind: 'lease', region: placement?.region ?? null };
        // A resize or enrollment recovery replaces its own running slot. Count the
        // new type below, without charging both old and new vCPU against capacity.
        if (request.kind === 'lease' && replace && placement?.provider === 'aws-ec2' &&
            ((placement.state === 'UNCONFIRMED' && placement.lastError === ENROLLMENT_FAILED) ||
                (placement.state === 'RUNNING' && request.resizeTo !== undefined)) && placement.region &&
            placement.generation === request.expected.generation && placement.leaseEpoch === request.expected.leaseEpoch) {
            releaseOwnSlot(counters, placement);
        }
        const instanceType = request.kind === 'create' ? instanceTypeForTier(request.tier)
            : request.resizeTo !== undefined ? instanceTypeForTier(request.resizeTo) : placement?.instanceType;
        const decision = decideAdmission({ config, counters, userId: request.userId, now, region, instanceType, userHoursExempt: deps.userHoursExempt });
        if (!decision.admit) {
            // The staging retained boot removes the pause's own reason and nothing else (as admitExportBoot's caps).
            const retained = request.kind === 'lease' && request.resizeTo === undefined && config.killSwitch && deps.stageRetainedBoot !== undefined
                && decision.reasons.includes('kill_switch')
                && await stageRetainedBootHolds(tx, deps.env ?? process.env, request.userId, placement, deps.stageRetainedBoot);
            const reasons = retained ? decision.reasons.filter(r => r !== 'kill_switch') : decision.reasons;
            // `candidate` is the decision only: the ticket, lease CAS and pool capacity check follow, and the committed
            // boot is aws-ec2.ts's `aws-open` cold/retained_boot_allowance line.
            if (deps.stageRetainedBoot !== undefined) logStageRetainedBoot(request.computerId, !retained ? 'not_held' : reasons.length > 0 ? 'refused' : 'candidate');
            if (reasons.length > 0) return { admitted: false, reason: reasons[0]!, reasons };
        }
        // Only a lease ever passes without an admit (above); a create always carries admission's region.
        const createRegion = decision.admit ? decision.region : undefined;

        // The only place a ticket is minted: after the decision admitted this exact request.
        const ticket = mintAdmissionTicket(tx, lock, { computerId: request.computerId, userId: request.userId, kind: request.kind });
        const result =
            request.kind === 'lease'
                ? await leasePlacement(tx, lock, ticket, {
                      computerId: request.computerId,
                      ownerUserId: request.userId,
                      expected: request.expected,
                      leaseUntil: request.leaseUntil,
                      replace,
                      resizeInstanceType: request.resizeTo !== undefined ? instanceType! : undefined,
                      fields: request.fields,
                  })
                : await createAwsPlacement(tx, lock, ticket, {
                      computerId: request.computerId,
                      ownerUserId: request.userId,
                      fields: {
                          ...request.fields,
                          ...request.fieldsFor?.(createRegion!),
                          // Admission's own decisions always win over caller-supplied fields.
                          region: createRegion!,
                          instanceType: instanceTypeForTier(request.tier),
                      },
                  });
        if (!result.ok) return { admitted: false, reason: result.reason === 'illegal_transition' ? 'cas_conflict' : result.reason };
        return { admitted: true, placement: result.placement };
    });
}

/** An image reservation seen by the claim's own reads or CAS (steps 3, 4, 7): the transaction rolls back, the claim waits. */
class ExportBootReserved extends Error {}
const reservedAs = async <T>(read: () => Promise<T>): Promise<T> => {
    try { return await read(); } catch (error) {
        if (error instanceof ImageJobConflictError) throw new ExportBootReserved();
        throw error;
    }
};

/**
 * The reverse move's export-boot claim (REVERSE-MOVE-CONTRACT §5.1.1): ONE `withAdmission` transaction that leases the
 * held computer's STOPPED placement as a replace (generation N+1, lease epoch E+1) and records the claim on the reverse
 * row (`recordInTx`) in the same transaction. 🔴 The only new caller of the ticket minter, inside the file that may name it.
 *
 * 1. Disabled config refuses before any statement, as `runAdmission`.
 * 2. Admission lock (withAdmission's first statement), then the computer lock: the claim serialises with the reverse
 *    create, `releaseExportBoot` and the flip (admission → computer, never the other way).
 * 3. Counters, under both locks.
 * 4. The placement: `aws-ec2`, this owner's, `STOPPED`, no job, at `expected`, else `cas_conflict`; a null or invalid region
 *    is `region_missing` (per computer, permanent) BEFORE `decideAdmission`, which would call it a deployment-wide wait.
 * 5. `decideAdmission` with the placement's own region and type, minus `user_hours_cap` and `user_egress_cap`: the move is
 *    EZiL's cost and ends EZiL's AWS cost, so the user's allowance never blocks it; real capacity does.
 *    5b. At `REVERSE_MOVE_MAX_ACTIVE` rows past `requested`, fleet-wide: `move_capacity` (a wait).
 * 6. The ticket. 7. The replace lease, keeping the placement's own type and region (no resize).
 * 8. `recordInTx(tx, leased)`: a throw (for example `lost_race`) rolls the lease back with it.
 *
 * An `ImageJobConflictError` from steps 3, 4 or 7 rolls the transaction back and answers `cas_conflict` (§5.2.1), never a
 * throw. Entitlement start gates do not apply (a Free user's size would be refused), and Free never uses the pool.
 */
export async function admitExportBoot(
    db: PlacementDb,
    input: {
        userId: string;
        computerId: string;
        /** The STOPPED row's generation N and lease epoch E. */
        expected: { generation: number; leaseEpoch: number };
        leaseUntil: Date;
        /** The boot's job, digest, fence and nonce hash (§5.1.2), written in the lease's own compare-and-swap. */
        fields: PlacementFields;
    },
    recordInTx: (tx: PlacementExecutor, leased: Placement) => Promise<void>,
    deps: AdmissionDeps = {},
): Promise<AdmissionOutcome> {
    const config = readAwsAdmissionConfig(deps.env ?? process.env);
    if (!config.enabled) return { admitted: false, reason: config.reason, reasons: [config.reason] };
    const now = (deps.now ?? (() => new Date()))();
    const userId = input.userId.toLowerCase(), computerId = input.computerId.toLowerCase();
    try {
        return await withAdmission(db, async (tx, lock): Promise<AdmissionOutcome> => {
            await lockComputerUnderAdmission(tx, lock, computerId);
            const counters = await reservedAs(() => readAdmissionCounters(tx, lock, { userId, computerId, monthStart: utcMonthStart(now), now }));
            const placement = (await reservedAs(() => readPlacement(tx, computerId))).record;
            if (!placement || placement.provider !== 'aws-ec2' || placement.ownerUserId !== userId || placement.state !== 'STOPPED'
                || placement.lifecycleJobId !== null || placement.generation !== input.expected.generation
                || placement.leaseEpoch !== input.expected.leaseEpoch) return { admitted: false, reason: 'cas_conflict' };
            if (typeof placement.region !== 'string' || !AWS_REGION_PATTERN.test(placement.region)) return { admitted: false, reason: 'region_missing' };
            const decision = decideAdmission({ config, counters, userId, now, region: { kind: 'lease', region: placement.region }, instanceType: placement.instanceType });
            if (!decision.admit) {
                const reasons = decision.reasons.filter(r => r !== 'user_hours_cap' && r !== 'user_egress_cap');
                if (reasons.length > 0) return { admitted: false, reason: reasons[0]!, reasons };
            }
            if (await createProviderReverseStore(tx).countHostBound() >= REVERSE_MOVE_MAX_ACTIVE) return { admitted: false, reason: 'move_capacity' };
            const ticket = mintAdmissionTicket(tx, lock, { computerId, userId, kind: 'lease' });
            const leased = await reservedAs(() => leasePlacement(tx, lock, ticket, {
                computerId, ownerUserId: userId, expected: input.expected, leaseUntil: input.leaseUntil, replace: true, fields: input.fields,
            }));
            if (!leased.ok) return { admitted: false, reason: 'cas_conflict' };
            await recordInTx(tx, leased.placement);
            return { admitted: true, placement: leased.placement };
        });
    } catch (error) {
        if (error instanceof ExportBootReserved) return { admitted: false, reason: 'cas_conflict' };
        throw error;
    }
}
