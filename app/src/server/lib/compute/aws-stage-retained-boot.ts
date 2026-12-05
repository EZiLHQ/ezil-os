/**
 * Staging-only retained-boot allowance: while the operations pause (`EZIL_AWS_KILL_SWITCH`) is on, ONE named owner may
 * reopen ONE named, already existing AWS computer on its retained data volume through the normal first-party open.
 *
 * 🔴 FAIL CLOSED. The pause stays on for everything else: every other owner and computer, a new computer, a resize,
 * pool adoption, replenishment and capacity demand, Restart, switches and every delegated or non-browser caller. The
 * allowance is read only when ALL of these hold, and any doubt is the ordinary `kill_switch` refusal:
 * - the deployment is os-staging (`EZIL_AWS_ENROLL_URL` is the staging enroll URL, as `aws-retained-rebase.ts`);
 * - AWS admission is enabled and the kill switch is on (with it off this module changes nothing);
 * - `EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE` is exactly `{"schemaVersion":1,"ownerUserId":…,"computerId":…}`
 *   (lowercase UUIDs, no other member, no duplicate member, at most 512 bytes);
 * - the ask is a cookie-session `intent: 'open'` POST from the staging OS origin itself (`stageRetainedBootOpen`);
 * - the placement is that owner's aws-ec2 row for that computer, STOPPED in Mumbai with no lifecycle job, its own
 *   volume, instance and fence, and the recorded lower is the deployment's.
 * Admission re-proves the placement, the lower and the absence of any migration, reverse move or capacity demand under
 * its own lock and removes only the `kill_switch` reason; every other refusal (capacity, caps, ownership) still refuses.
 */
import { z } from 'zod';
import { isCrossOriginWrite, type OriginCheckRequest } from '@/utils/request-origin';
import { readAwsAdmissionConfig, readAwsEnrollUrl, type Env } from './aws-config';
import { parseRebaseJson } from './aws-rebase-json';
import { readActiveDemandForComputer } from './capacity-demand';
import { readRecordedLowerDigest, type Placement, type PlacementExecutor } from './placement';
import { createProviderReverseStore, forwardMoveBusy, reverseMovesTablePresent } from './provider-reverse-store';

export const STAGE_RETAINED_BOOT_ENV = 'EZIL_AWS_STAGE_RETAINED_BOOT_ALLOWANCE';
const STAGING_ENROLL_URL = 'https://os-staging.ezil.work/api/compute/aws/enroll';
const STAGING_OS_ORIGIN = 'https://os-staging.ezil.work';
const STAGE_REGION = 'ap-south-1';
/** aws-receipts.ts `POOL_RELEASED` (pinned by the tests): a pool session ended and handed its host back. */
const POOL_RELEASED = 'pool_released';
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const AllowanceSchema = z.object({ schemaVersion: z.literal(1), ownerUserId: UUID, computerId: UUID }).strict();
export type StageRetainedBootAllowance = z.infer<typeof AllowanceSchema>;

/** What the open saw before admission; admission re-reads and compares every field under its lock. */
export interface StageRetainedBootExpected {
    volumeId: string;
    instanceType: string;
    lowerImageDigest: string;
}

/** The allowance, or null: not staging, the pause off, AWS admission off or invalid, or a missing or malformed value. */
export function readStageRetainedBootAllowance(env: Env): StageRetainedBootAllowance | null {
    const raw = env[STAGE_RETAINED_BOOT_ENV];
    if (raw === undefined || readAwsEnrollUrl(env) !== STAGING_ENROLL_URL) return null;
    const config = readAwsAdmissionConfig(env);
    if (!config.enabled || !config.killSwitch) return null;
    let parsed: unknown;
    try { parsed = parseRebaseJson(raw, 512); } catch { return null; }
    const allowance = AllowanceSchema.safeParse(parsed);
    return allowance.success ? allowance.data : null;
}

/**
 * The ask is the owner's own browser open on the staging OS: `intent: 'open'`, a cookie session (no Authorization
 * header, no delegation), the staging OS origin and a same-origin fetch. Routes compute this from the request itself;
 * no request body, header value or tRPC input can set it.
 */
export function isStageFirstPartyOpen(request: OriginCheckRequest, intent: unknown, delegated: boolean): boolean {
    return intent === 'open' && !delegated && request.method.toUpperCase() === 'POST'
        && request.headers.get('authorization') === null && request.headers.get('origin') === STAGING_OS_ORIGIN
        && request.headers.get('sec-fetch-site') === 'same-origin' && !isCrossOriginWrite(request);
}

/** The allowance names exactly this owner and this aws-ec2 placement (any state): the read-only progress view. */
export function stageRetainedBootNames(allowance: StageRetainedBootAllowance | null, p: Placement | null): boolean {
    return !!allowance && !!p && p.provider === 'aws-ec2' && p.computerId === allowance.computerId
        && p.ownerUserId === allowance.ownerUserId && p.region === STAGE_REGION;
}

/** The exact retained boot this allowance covers: the named STOPPED Mumbai placement, nothing in flight, nothing missing. */
export function stageRetainedBootStopped(allowance: StageRetainedBootAllowance | null, userId: string, p: Placement | null): p is Placement {
    return stageRetainedBootNames(allowance, p) && userId.toLowerCase() === allowance!.ownerUserId
        && p!.state === 'STOPPED' && p!.lifecycleJobId === null && p!.lifecycleDigest === null
        && (p!.lastError === null || p!.lastError === POOL_RELEASED)
        && !!p!.instanceId && !!p!.volumeId && !!p!.instanceType && !!p!.fsUuid && !!p!.fenceToken && !!p!.zoneId;
}

/**
 * Admission's own proof, inside its transaction after the admission lock and the placement read: the allowance still
 * names this STOPPED placement, which still has the volume and type the open saw, the recorded lower is still the
 * deployment's, and no migration, reverse move or capacity demand holds the computer.
 */
export async function stageRetainedBootHolds(tx: PlacementExecutor, env: Env, userId: string, p: Placement | null,
    expected: StageRetainedBootExpected): Promise<boolean> {
    const allowance = readStageRetainedBootAllowance(env);
    if (!stageRetainedBootStopped(allowance, userId, p) || p.volumeId !== expected.volumeId
        || p.instanceType !== expected.instanceType || !/^sha256:[0-9a-f]{64}$/.test(expected.lowerImageDigest)) return false;
    if (await readRecordedLowerDigest(tx, p.computerId) !== expected.lowerImageDigest) return false;
    // A forward move holds the computer while active, or failed with its AWS provision not yet released.
    if (await forwardMoveBusy(tx, p.computerId)) return false;
    if (await reverseMovesTablePresent(tx) && await createProviderReverseStore(tx).readActiveByComputer(p.computerId)) return false;
    return await readActiveDemandForComputer(tx, p.computerId) === null;
}

/**
 * One line per admission decision under the allowance: the computer's first 8 characters and the outcome, nothing else.
 * `candidate` precedes the ticket and lease CAS; only aws-ec2.ts's committed `aws-open` line says a boot was admitted.
 */
export function logStageRetainedBoot(computerId: string, outcome: 'candidate' | 'refused' | 'not_held'): void {
    console.info(JSON.stringify({ event: 'aws-stage-retained-boot', computer: computerId.slice(0, 8), outcome }));
}
