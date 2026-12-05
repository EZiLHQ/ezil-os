/**
 * Staging retained-boot allowance (aws-stage-retained-boot.ts): the parser and first-party gate, admission's locked
 * re-proof (only `kill_switch` is removed), and the read-only progress agreeing for the same owner and placement.
 */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { runAdmission } from './admission';
import { POOL_RELEASED } from './aws-receipts';
import {
    isStageFirstPartyOpen, readStageRetainedBootAllowance, STAGE_RETAINED_BOOT_ENV, stageRetainedBootNames, stageRetainedBootStopped,
    type StageRetainedBootExpected,
} from './aws-stage-retained-boot';
import { createFakePlacementDb, placementRow } from './fake-placement-db.test-support';
import type { Placement, PlacementDb, PlacementExecutor } from './placement';
import { describeProgress } from './progress';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const COMPUTER = '9cbb45b7-706f-4f9f-a32f-f8c1a5e0e871';
const SIBLING = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
const VOLUME = 'vol-0123456789abcdef0';
const LOWER = `sha256:${'a'.repeat(64)}`;
const NOW = new Date('2026-10-13T12:00:00Z');
const STAGING_ENROLL = 'https://os-staging.ezil.work/api/compute/aws/enroll';
const allowance = (over: Record<string, unknown> = {}) => JSON.stringify({ schemaVersion: 1, ownerUserId: OWNER, computerId: COMPUTER, ...over });

const ENV: Record<string, string | undefined> = {
    EZIL_AWS_COMPUTERS_ENABLED: '1', AWS_MAX_RUNNING: '2', EZIL_AWS_USER_MONTHLY_HOURS: '100', EZIL_AWS_GLOBAL_MONTHLY_HOURS: '600',
    EZIL_AWS_USER_MONTHLY_EGRESS_GB: '50', EZIL_AWS_GLOBAL_MONTHLY_EGRESS_GB: '200', AWS_REGIONS: 'ap-south-1', EZIL_AWS_MAX_RUNNING_AP_SOUTH_1: '2',
    EZIL_AWS_KILL_SWITCH: '1', EZIL_AWS_ENROLL_URL: STAGING_ENROLL, [STAGE_RETAINED_BOOT_ENV]: allowance(),
};
const EXPECTED: StageRetainedBootExpected = { volumeId: VOLUME, instanceType: 'm6i.large', lowerImageDigest: LOWER };

const stoppedRow = (over: Record<string, unknown> = {}) => placementRow({
    computer_id: COMPUTER, owner_user_id: OWNER, state: 'STOPPED', generation: 3, lease_epoch: 7, region: 'ap-south-1', zone_id: 'aps1-az1',
    instance_id: 'i-0123456789abcdef0', instance_type: 'm6i.large', volume_id: VOLUME, fs_uuid: '44444444-4444-4444-8444-444444444444',
    fence_token: '55555555-5555-4555-8555-555555555555', last_error: POOL_RELEASED, lower_image_digest: LOWER, ...over,
});
const placement = (over: Partial<Placement> = {}): Placement => ({
    computerId: COMPUTER, ownerUserId: OWNER, provider: 'aws-ec2', store: 'ebs', generation: 3, leaseEpoch: 7, state: 'STOPPED',
    region: 'ap-south-1', zoneId: 'aps1-az1', instanceId: 'i-0123456789abcdef0', instanceType: 'm6i.large', volumeId: VOLUME,
    fsUuid: '44444444-4444-4444-8444-444444444444', tunnelId: null, enrollNonceHash: null, enrollExpiresAt: null, enrollConsumedHash: null,
    leaseUntil: null, presenceAt: null, fenceToken: '55555555-5555-4555-8555-555555555555', lifecycleJobId: null, lifecycleDigest: null,
    lastError: POOL_RELEASED, updatedAt: new Date('2026-10-13T11:40:00Z'), ...over,
});

describe('allowance parsing: staging only, the pause on, exact shape', () => {
    it('reads the exact owner and computer on os-staging under the pause', () => {
        expect(readStageRetainedBootAllowance(ENV)).toEqual({ schemaVersion: 1, ownerUserId: OWNER, computerId: COMPUTER });
        // The sibling module's marker is the one a released pool session leaves.
        expect(POOL_RELEASED).toBe('pool_released');
    });

    it.each([
        ['absent', { [STAGE_RETAINED_BOOT_ENV]: undefined }],
        ['production enroll URL', { EZIL_AWS_ENROLL_URL: 'https://os.ezil.work/api/compute/aws/enroll' }],
        ['no enroll URL', { EZIL_AWS_ENROLL_URL: undefined }],
        ['kill switch off', { EZIL_AWS_KILL_SWITCH: '0' }],
        ['kill switch absent', { EZIL_AWS_KILL_SWITCH: undefined }],
        ['AWS disabled', { EZIL_AWS_COMPUTERS_ENABLED: '0' }],
        ['admission config invalid', { AWS_MAX_RUNNING: 'x' }],
        ['schema 2', { [STAGE_RETAINED_BOOT_ENV]: allowance({ schemaVersion: 2 }) }],
        ['extra member', { [STAGE_RETAINED_BOOT_ENV]: allowance({ volumeId: VOLUME }) }],
        ['uppercase computer', { [STAGE_RETAINED_BOOT_ENV]: allowance({ computerId: COMPUTER.toUpperCase() }) }],
        ['wildcard computer', { [STAGE_RETAINED_BOOT_ENV]: allowance({ computerId: '*' }) }],
        ['missing owner', { [STAGE_RETAINED_BOOT_ENV]: JSON.stringify({ schemaVersion: 1, computerId: COMPUTER }) }],
        ['duplicate member', { [STAGE_RETAINED_BOOT_ENV]: `{"schemaVersion":1,"ownerUserId":"${OTHER}","ownerUserId":"${OWNER}","computerId":"${COMPUTER}"}` }],
        ['oversized', { [STAGE_RETAINED_BOOT_ENV]: allowance().replace('{', `{${' '.repeat(512)}`) }],
        ['not JSON', { [STAGE_RETAINED_BOOT_ENV]: 'owner,computer' }],
    ])('%s: no allowance', (_name, over) => {
        expect(readStageRetainedBootAllowance({ ...ENV, ...over })).toBeNull();
    });
});

describe('first-party open: the owner\'s own staging browser POST with intent open', () => {
    const request = (headers: Record<string, string>, method = 'POST') => ({ method, headers: new Headers(headers) });
    const ok = { origin: 'https://os-staging.ezil.work', 'sec-fetch-site': 'same-origin' };

    it('accepts only the exact first-party shape', () => {
        expect(isStageFirstPartyOpen(request(ok), 'open', false)).toBe(true);
    });

    it.each([
        ['warm intent', request(ok), 'warm', false],
        ['no intent', request(ok), undefined, false],
        ['delegated', request(ok), 'open', true],
        ['bearer client', request({ ...ok, authorization: 'Bearer x' }), 'open', false],
        ['production origin', request({ ...ok, origin: 'https://os.ezil.work' }), 'open', false],
        ['no origin', request({ 'sec-fetch-site': 'same-origin' }), 'open', false],
        ['same-site page', request({ ...ok, 'sec-fetch-site': 'same-site' }), 'open', false],
        ['no fetch metadata', request({ origin: ok.origin }), 'open', false],
        ['GET', request(ok, 'GET'), 'open', false],
    ])('%s: refused', (_name, req, intent, delegated) => {
        expect(isStageFirstPartyOpen(req, intent, delegated)).toBe(false);
    });
});

describe('placement match: only the named STOPPED Mumbai row with nothing in flight', () => {
    const named = readStageRetainedBootAllowance(ENV);

    it('matches the exact row, released or plainly stopped', () => {
        expect(stageRetainedBootStopped(named, OWNER, placement())).toBe(true);
        expect(stageRetainedBootStopped(named, OWNER.toUpperCase(), placement({ lastError: null }))).toBe(true);
    });

    it.each([
        ['another caller', OTHER, {}],
        ['another owner\'s row', OWNER, { ownerUserId: OTHER }],
        ['the owner\'s other computer', OWNER, { computerId: SIBLING }],
        ['cloudflare', OWNER, { provider: 'cloudflare' as const }],
        ['running', OWNER, { state: 'RUNNING' as const }],
        ['unconfirmed', OWNER, { state: 'UNCONFIRMED' as const }],
        ['job in flight', OWNER, { lifecycleJobId: '66666666-6666-4666-8666-666666666666' }],
        ['digest left', OWNER, { lifecycleDigest: 'f'.repeat(64) }],
        ['instance lost', OWNER, { lastError: 'instance_lost' }],
        ['failed pool release', OWNER, { lastError: 'pool_open_release_failed' }],
        ['another region', OWNER, { region: 'us-east-1' }],
        ['no volume', OWNER, { volumeId: null }],
        ['no fence', OWNER, { fenceToken: null }],
    ])('%s: no match', (_name, caller, over) => {
        expect(stageRetainedBootStopped(named, caller, placement(over))).toBe(false);
    });

    it('no allowance matches nothing', () => {
        expect(stageRetainedBootStopped(null, OWNER, placement())).toBe(false);
        expect(stageRetainedBootStopped(readStageRetainedBootAllowance({ ...ENV, EZIL_AWS_KILL_SWITCH: '0' }), OWNER, placement())).toBe(false);
    });
});

/** The fake database, with a forward move answer for `forwardMoveBusy` (the base fake has no migration rows). */
function seeded(rows: Record<string, unknown>[] = [stoppedRow()], options: { forwardBusy?: boolean; demands?: Record<string, unknown>[] } = {}) {
    const fake = createFakePlacementDb({ placements: rows, computers: [{ id: COMPUTER, user_id: OWNER }, { id: SIBLING, user_id: OWNER }],
        demands: options.demands });
    const dialect = new PgDialect();
    const busy = (q: SQL) => options.forwardBusy && dialect.sqlToQuery(q).sql.includes('AS busy FROM public.ezil_compute_migrations');
    const wrap = (x: PlacementExecutor): PlacementExecutor => ({ execute: async (q: SQL) => busy(q) ? { rows: [{ busy: 1 }] } : x.execute(q) }) as PlacementExecutor;
    const db = { execute: (q: SQL) => wrap(fake.db as unknown as PlacementExecutor).execute(q),
        transaction: <T>(fn: (tx: PlacementExecutor) => Promise<T>) => fake.db.transaction(tx => fn(wrap(tx as PlacementExecutor))) } as unknown as PlacementDb;
    return { ...fake, db };
}
const lease = (over: Record<string, unknown> = {}) => ({ kind: 'lease', userId: OWNER, computerId: COMPUTER, expected: { generation: 3, leaseEpoch: 7 },
    leaseUntil: new Date(NOW.getTime() + 3_600_000), replace: true, ...over }) as Parameters<typeof runAdmission>[1];
/** `expected: null` is an ask without the first-party flag. */
const admit = (db: PlacementDb, over: Record<string, unknown> = {}, env = ENV, expected: StageRetainedBootExpected | null = EXPECTED) =>
    runAdmission(db, lease(over), { env, now: () => NOW, ...(expected ? { stageRetainedBoot: expected } : {}) });

describe('admission re-proves the allowance under its lock and removes only kill_switch', () => {
    it('admits the exact retained boot as a replace lease of the same row and volume', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const { db, placements } = seeded();
        expect(await admit(db)).toMatchObject({ admitted: true, placement: { state: 'LEASED', generation: 4, leaseEpoch: 8, volumeId: VOLUME, instanceType: 'm6i.large' } });
        expect(placements).toHaveLength(1);
        expect(info.mock.calls.map(c => String(c[0]))).toContain(JSON.stringify({ event: 'aws-stage-retained-boot', computer: COMPUTER.slice(0, 8), outcome: 'candidate' }));
        info.mockRestore();
    });

    it('a start-in-place lease of the same row is admitted too', async () => {
        expect(await admit(seeded([stoppedRow({ last_error: null })]).db, { replace: false })).toMatchObject({ admitted: true, placement: { generation: 3, leaseEpoch: 8 } });
    });

    it('without the first-party flag the pause refuses as before', async () => {
        expect(await admit(seeded().db, {}, ENV, null)).toMatchObject({ admitted: false, reason: 'kill_switch', reasons: ['kill_switch'] });
    });

    it.each([
        ['production deployment', {}, { ...ENV, EZIL_AWS_ENROLL_URL: 'https://os.ezil.work/api/compute/aws/enroll' }, [stoppedRow()], EXPECTED],
        ['allowance absent', {}, { ...ENV, [STAGE_RETAINED_BOOT_ENV]: undefined }, [stoppedRow()], EXPECTED],
        ['allowance for another owner', {}, { ...ENV, [STAGE_RETAINED_BOOT_ENV]: allowance({ ownerUserId: OTHER }) }, [stoppedRow()], EXPECTED],
        ['allowance for another computer', {}, { ...ENV, [STAGE_RETAINED_BOOT_ENV]: allowance({ computerId: SIBLING }) }, [stoppedRow()], EXPECTED],
        ['the owner\'s other computer', { computerId: SIBLING }, ENV, [stoppedRow(), stoppedRow({ computer_id: SIBLING, volume_id: 'vol-0fedcba9876543210' })], EXPECTED],
        ['row moved to running', {}, ENV, [stoppedRow({ state: 'RUNNING' })], EXPECTED],
        ['job in flight', {}, ENV, [stoppedRow({ lifecycle_job_id: '66666666-6666-4666-8666-666666666666' })], EXPECTED],
        ['row in another region', {}, ENV, [stoppedRow({ region: 'us-east-1' })], EXPECTED],
        ['another volume than the open saw', {}, ENV, [stoppedRow({ volume_id: 'vol-0fedcba9876543210' })], EXPECTED],
        ['another type than the open saw', {}, ENV, [stoppedRow({ instance_type: 'c6i.xlarge' })], EXPECTED],
        ['recorded lower moved', {}, ENV, [stoppedRow({ lower_image_digest: `sha256:${'b'.repeat(64)}` })], EXPECTED],
        ['lower never recorded', {}, ENV, [stoppedRow({ lower_image_digest: null })], EXPECTED],
        ['malformed expected lower', {}, ENV, [stoppedRow()], { ...EXPECTED, lowerImageDigest: 'sha256:x' }],
        ['a resize', { resizeTo: 'compute4' }, ENV, [stoppedRow()], EXPECTED],
    ])('%s: kill_switch still refuses', async (_name, over, env, rows, expected) => {
        const { db, placements } = seeded(rows);
        const before = JSON.stringify(placements);
        expect(await admit(db, over, env, expected)).toMatchObject({ admitted: false, reason: 'kill_switch' });
        expect(JSON.stringify(placements)).toBe(before);
    });

    it('another caller is not the owner: ownership refuses first, the pause still refuses', async () => {
        expect(await admit(seeded().db, { userId: OTHER })).toMatchObject({ admitted: false, reasons: expect.arrayContaining(['computer_not_owned', 'kill_switch']) });
    });

    it('a stale generation is a lost race, never a boot', async () => {
        expect(await admit(seeded().db, { expected: { generation: 3, leaseEpoch: 6 } })).toMatchObject({ admitted: false, reason: 'cas_conflict' });
    });

    it('a forward move still owning the computer (active, or failed with an unreleased AWS provision) refuses', async () => {
        expect(await admit(seeded([stoppedRow()], { forwardBusy: true }).db)).toMatchObject({ admitted: false, reason: 'kill_switch' });
    });

    it('an active capacity demand for the computer refuses (the paused scheduler owns it)', async () => {
        const demand = { id: '77777777-7777-4777-8777-777777777777', request_id: '88888888-8888-4888-8888-888888888888', owner_user_id: OWNER,
            computer_id: COMPUTER, kind: 'wake', region: 'ap-south-1', zone_id: 'aps1-az1', instance_type: 'm6i.large', vcpu: 2, deployment_digest: 'd'.repeat(64),
            source_generation: 3, source_lease_epoch: 7, state: 'active', revision: 1, cleanup: [], created_at: new Date(NOW.getTime() - 60_000),
            expires_at: new Date(NOW.getTime() + 600_000), closed_at: null };
        expect(await admit(seeded([stoppedRow()], { demands: [demand] }).db)).toMatchObject({ admitted: false, reasons: expect.arrayContaining(['kill_switch']) });
    });

    it.each([
        ['fleet budget', { AWS_MAX_RUNNING: '1' }, 'max_running'],
        ['regional budget', { EZIL_AWS_MAX_RUNNING_AP_SOUTH_1: '1' }, 'region_capacity'],
        ['fleet hours', { EZIL_AWS_GLOBAL_MONTHLY_HOURS: '0' }, 'global_hours_cap'],
        ['fleet egress', { EZIL_AWS_GLOBAL_MONTHLY_EGRESS_GB: '0' }, 'global_egress_cap'],
    ])('%s still refuses with the allowance (only kill_switch is removed)', async (_name, over, reason) => {
        const running = placementRow({ computer_id: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3', owner_user_id: OTHER, state: 'RUNNING', region: 'ap-south-1', instance_type: 'm6i.large' });
        const result = await admit(seeded([stoppedRow(), running]).db, {}, { ...ENV, ...over });
        expect(result).toMatchObject({ admitted: false, reason });
        expect((result as { reasons?: string[] }).reasons).not.toContain('kill_switch');
    });

    it('with the pause off the flag changes nothing: the ordinary lease', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        expect(await admit(seeded().db, {}, { ...ENV, EZIL_AWS_KILL_SWITCH: '0' })).toMatchObject({ admitted: true });
        expect(info.mock.calls.map(c => String(c[0])).some(line => line.includes('aws-stage-retained-boot'))).toBe(false);
        info.mockRestore();
    });

    it('never applies to a create', async () => {
        const { db } = seeded([]);
        expect(await runAdmission(db, { kind: 'create', userId: OWNER, computerId: COMPUTER, tier: 'plus' }, { env: ENV, now: () => NOW, stageRetainedBoot: EXPECTED }))
            .toMatchObject({ admitted: false, reason: 'kill_switch' });
    });
});

describe('read-only progress agrees for the same owner and placement', () => {
    it('the named placement is not paused, whatever its state', () => {
        for (const state of ['STOPPED', 'LEASED', 'STARTING', 'RUNNING'] as const) {
            expect(describeProgress(COMPUTER, placement({ state }), null, ENV, NOW)).toMatchObject({ paused: false, operationsPaused: false });
        }
        expect(stageRetainedBootNames(readStageRetainedBootAllowance(ENV), placement())).toBe(true);
    });

    it.each([
        ['another owner\'s row', placement({ ownerUserId: OTHER }), ENV],
        ['the owner\'s other computer', placement({ computerId: SIBLING }), ENV],
        ['another region', placement({ region: 'us-east-1' }), ENV],
        ['production deployment', placement(), { ...ENV, EZIL_AWS_ENROLL_URL: 'https://os.ezil.work/api/compute/aws/enroll' }],
        ['allowance absent', placement(), { ...ENV, [STAGE_RETAINED_BOOT_ENV]: undefined }],
        ['AWS disabled', placement(), { ...ENV, EZIL_AWS_COMPUTERS_ENABLED: '0' }],
    ])('%s: still operations_paused', (_name, p, env) => {
        expect(describeProgress(p.computerId, p, null, env, NOW)).toMatchObject({ stage: 'operations_paused', paused: true });
    });
});
