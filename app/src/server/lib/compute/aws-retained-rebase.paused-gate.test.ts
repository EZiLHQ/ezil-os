import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { preparationFor } from './aws-rebase-evidence';
import { handleImageRebase, type ImageRebaseDeps } from './aws-rebase-orchestrator';
import { resumeImageRecovery } from './aws-rebase-recover-orchestrator';
import { rebaseManifestSha256 } from './aws-rebase-release';
import { isRetainedRebaseJob } from './aws-retained-rebase';
import { pausedRetainedSetup, STAGING_ENROLL } from './aws-retained-rebase.paused.test-support';
import { placementRow } from './fake-placement-db.test-support';

/**
 * docs/aws-computers/RETAINED-PAUSED-HOP-CONTRACT.md, "Everything else stays paused" and "Failure handling": with
 * `EZIL_AWS_KILL_SWITCH=1` only the signed route's launch of THIS retained hop, inside its exact approval window, passes
 * admission. Production, a drifted or missing window, any other route or job kind, every normal limit, rebind after a
 * failed launch and recovery of an undispatched launch all stay refused.
 */

type Paused = ReturnType<typeof pausedRetainedSetup>;

const PRODUCTION_ENROLL = 'https://os.ezil.work/api/compute/aws/enroll';
const OTHER_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_COMPUTER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REFUSED = '[image-rebase] AWS launch admission refused';

let info: MockInstance, warn: MockInstance;
beforeEach(() => {
    info = vi.spyOn(console, 'info').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

/** Every `aws-retained-paused-launch` line logged so far, parsed. */
function pausedLines(): unknown[] {
    return info.mock.calls.flatMap(([text]) => {
        if (typeof text !== 'string') return [];
        try {
            const parsed = JSON.parse(text) as { event?: unknown } | null;
            return parsed?.event === 'aws-retained-paused-launch' ? [parsed] : [];
        } catch { return []; }
    });
}
const line = (s: Paused, outcome: 'admitted' | 'refused' | 'not_held') =>
    ({ event: 'aws-retained-paused-launch', computer: s.source.computerId.slice(0, 8), outcome });
/** The `reason` of every launch/rebind admission refusal warned so far. */
const refusedReasons = () => warn.mock.calls.filter(([message]) => message === REFUSED).map(([, detail]) => (detail as { reason: unknown }).reason);

/** Nothing launched: the job is still `snapshot_ready` without a launch document, the placement STOPPED, only the preparation started. */
async function expectNotLaunched(s: Paused, jobId: string) {
    const { job, placement } = await s.deps.store.inspect(s.source.computerId);
    expect(job).toMatchObject({ jobId, phase: 'snapshot_ready', launchDocument: null, launchJobId: null, launchExecutionArn: null });
    expect(placement).toMatchObject({ state: 'STOPPED', lifecycleJobId: null });
    const prep = preparationFor(job!);
    expect(s.started.map(w => [w.stateMachineArn, w.name])).toEqual([[prep.stateMachineArn, prep.name]]);
}

async function expectLaunchRefused(s: Paused, jobId: string) {
    expect(await s.launch(jobId)).toMatchObject({ status: 409,
        body: { eligible: false, jobId, phase: 'snapshot_ready', failureCode: 'operator_required' } });
    await expectNotLaunched(s, jobId);
}

/** Control after the fault is undone: the very same launch is admitted and dispatched, so the fault alone kept the gate shut. */
async function expectLaunchAdmitted(s: Paused, jobId: string) {
    expect(await s.launch(jobId)).toMatchObject({ status: 202, body: { eligible: true, jobId, phase: 'launch_pending', failureCode: null } });
    expect(s.started).toHaveLength(2);
}

describe('production and unscoped approvals: the signed retained launch is not held', () => {
    const faults: [string, (s: Paused) => void][] = [
        ['production enroll URL', s => { s.env.EZIL_AWS_ENROLL_URL = PRODUCTION_ENROLL; }],
        ['approval key removed', s => { delete s.env.EZIL_AWS_RETAINED_REBASE_APPROVAL; }],
        ['approval without pausedLaunchExpiresAt', s => { delete s.approval.pausedLaunchExpiresAt; s.apply(); }],
        ['approval naming another computerId', s => { s.approval.computerId = OTHER_UUID; s.apply(); }],
        ['approval naming another ownerUserId', s => { s.approval.ownerUserId = OTHER_UUID; s.apply(); }],
        ['approval naming another sourceFenceToken', s => { s.approval.sourceFenceToken = OTHER_UUID; s.apply(); }],
        ['approval naming another sourceLeaseEpoch', s => { s.approval.sourceLeaseEpoch = (s.approval.sourceLeaseEpoch as number) + 1; s.apply(); }],
        ['approval naming another sourceGeneration', s => { s.approval.sourceGeneration = (s.approval.sourceGeneration as number) + 1; s.apply(); }],
        ['approval naming another sourceLowerDigest', s => { s.approval.sourceLowerDigest = 'sha256:' + 'e'.repeat(64); s.apply(); }],
        ['approval pinning another retainedManifestSha256', s => { s.approval.retainedManifestSha256 = rebaseManifestSha256(s.active); s.apply(); }],
    ];

    it.each(faults)('%s: launch refused operator_required, logged not_held, warned kill_switch', async (_name, fault) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        const approval = structuredClone(s.approval);
        fault(s);
        await expectLaunchRefused(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'not_held')]);
        expect(refusedReasons()).toEqual(['kill_switch']);

        for (const key of Object.keys(s.approval)) delete s.approval[key];
        Object.assign(s.approval, approval);
        s.env.EZIL_AWS_ENROLL_URL = STAGING_ENROLL;
        s.apply();
        await expectLaunchAdmitted(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'not_held'), line(s, 'admitted')]);
    });
});

describe('not the signed retained launch: no pause exception and no paused line', () => {
    it.each([['undefined', undefined], ['false', false]] as const)('allowRetainedTarget %s: the retained launch never reaches admission', async (_name, flag) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        const admitLaunch = vi.spyOn(s.deps.store, 'admitLaunch');
        const deps = { ...s.deps, allowRetainedTarget: flag } as unknown as ImageRebaseDeps;
        expect(await handleImageRebase(deps, { schemaVersion: 1, operation: 'launch', computerId: s.source.computerId, jobId }))
            .toMatchObject({ status: 409, body: { eligible: false, jobId, phase: 'snapshot_ready', failureCode: 'image_job_conflict' } });
        expect(admitLaunch).not.toHaveBeenCalled();
        await expectNotLaunched(s, jobId);
        expect(pausedLines()).toEqual([]);
        expect(refusedReasons()).toEqual([]);

        await expectLaunchAdmitted(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'admitted')]);
    });

    it('owner open (automatic) never launches, admits or logs the retained job', async () => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        const admitLaunch = vi.spyOn(s.deps.store, 'admitLaunch');
        const canBoot = vi.fn(async () => true), bindJob = vi.fn(async () => {});
        const open = (expectedJobId?: string) => ({ ownerUserId: s.owner, allowStart: true, canBoot, bindJob, ...(expectedJobId ? { expectedJobId } : {}) });
        const plain = { schemaVersion: 1, operation: 'prepare', computerId: s.source.computerId, jobId: null };
        expect(await handleImageRebase(s.deps, s.request('prepare'), open()))
            .toMatchObject({ status: 409, body: { eligible: false, failureCode: 'operator_required' } });
        expect(await handleImageRebase(s.deps, plain, open()))
            .toMatchObject({ status: 409, body: { eligible: false, failureCode: null } });
        expect(await handleImageRebase(s.deps, plain, open(jobId)))
            .toMatchObject({ status: 403, body: { eligible: false, failureCode: 'operator_required' } });
        expect(admitLaunch).not.toHaveBeenCalled();
        expect(canBoot).not.toHaveBeenCalled();
        expect(bindJob).not.toHaveBeenCalled();
        await expectNotLaunched(s, jobId);
        expect(pausedLines()).toEqual([]);
        expect(refusedReasons()).toEqual([]);
    });

    it('a non-retained operator job under the pause refuses operator_required even with a valid-looking approval present', async () => {
        const s = pausedRetainedSetup();
        // The ordinary adjacent update: the STOPPED source is on the retained record's lower, its target is the active record.
        s.setProvision(s.retainedDeployment);
        const hint = s.setRelease({ deployment: s.retainedDeployment });
        s.fake.placements[0]!.lower_image_digest = s.retainedDeployment.lowerImageDigest;
        // A final-hop approval for exactly this source with an open window: everything except a retained-classified job.
        Object.assign(s.approval, { sourceLowerDigest: s.retainedDeployment.lowerImageDigest, retainedManifestSha256: rebaseManifestSha256(s.active) });
        s.apply();
        const prepared = await s.signed('prepare', { retainedTargetManifestSha256: undefined, sourceRetirementExecutionArn: hint });
        expect(prepared.body).toMatchObject({ eligible: true, phase: 'fencing' });
        const jobId = prepared.body.jobId!;
        const job = await s.current();
        expect(isRetainedRebaseJob(job)).toBe(false);
        expect(job.targetRelease).toEqual(s.active);
        await s.completePreparation();
        expect((await s.verify(jobId)).body).toMatchObject({ eligible: true, jobId, phase: 'snapshot_ready' });

        const admitLaunch = vi.spyOn(s.deps.store, 'admitLaunch');
        await expectLaunchRefused(s, jobId);
        expect(admitLaunch).toHaveBeenCalledTimes(1);
        expect(admitLaunch.mock.calls[0]![3]).toBeUndefined();
        expect(pausedLines()).toEqual([]);
        expect(refusedReasons()).toEqual(['kill_switch']);

        s.env.EZIL_AWS_KILL_SWITCH = '0';
        await expectLaunchAdmitted(s, jobId);
        expect(pausedLines()).toEqual([]);
    });
});

describe('normal admission limits still refuse inside a valid window', () => {
    it.each([
        ['AWS_MAX_RUNNING', 'max_running'],
        ['EZIL_AWS_MAX_RUNNING_AP_SOUTH_1', 'region_capacity'],
        ['EZIL_AWS_USER_MONTHLY_HOURS', 'user_hours_cap'],
        ['EZIL_AWS_GLOBAL_MONTHLY_HOURS', 'global_hours_cap'],
        ['EZIL_AWS_USER_MONTHLY_EGRESS_GB', 'user_egress_cap'],
        ['EZIL_AWS_GLOBAL_MONTHLY_EGRESS_GB', 'global_egress_cap'],
    ] as const)('%s=0: refused operator_required, logged refused, warned %s (never kill_switch)', async (name, reason) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        const original = s.env[name];
        s.env[name] = '0';
        await expectLaunchRefused(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'refused')]);
        expect(refusedReasons()).toEqual([reason]);

        s.env[name] = original;
        await expectLaunchAdmitted(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'refused'), line(s, 'admitted')]);
    });

    it('the one-AWS-computer rule: refused operator_required, logged refused, warned user_has_aws_computer', async () => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        s.fake.placements.push(placementRow({ computer_id: OTHER_COMPUTER, owner_user_id: s.owner }));
        await expectLaunchRefused(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'refused')]);
        expect(refusedReasons()).toEqual(['user_has_aws_computer']);

        s.fake.placements.pop();
        await expectLaunchAdmitted(s, jobId);
        expect(pausedLines()).toEqual([line(s, 'refused'), line(s, 'admitted')]);
    });
});

describe('no rebind or recover carve-out under the pause', () => {
    /** A signed retained launch admitted in its window and dispatched, whose execution FAILED; recovery restored it to `restore_pending`. */
    async function restoredAfterFailedLaunch() {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        expect((await s.launch(jobId)).body).toMatchObject({ eligible: true, jobId, phase: 'launch_pending' });
        expect(pausedLines()).toEqual([line(s, 'admitted')]);
        Object.assign(s.executions.get((await s.current()).launchExecutionArn!)!, { status: 'FAILED' });
        expect((await s.verify(jobId)).body).toMatchObject({ jobId, phase: 'failed', failureCode: 'launch_failed' });
        expect((await s.run('recover', jobId)).body).toMatchObject({ jobId, phase: 'restore_pending' });
        await s.completeRecovery();
        expect(s.started).toHaveLength(3);
        info.mockClear();
        warn.mockClear();
        return { s, jobId };
    }

    it('rebind after a failed retained launch is refused while the pause is on: restore_pending, no rebind StartExecution', async () => {
        const { s, jobId } = await restoredAfterFailedLaunch();
        const admitRebind = vi.spyOn(s.deps.store, 'admitRebind');
        expect(await s.run('recover', jobId)).toMatchObject({ status: 409,
            body: { eligible: false, jobId, phase: 'restore_pending', failureCode: 'operator_required' } });
        expect(admitRebind).toHaveBeenCalledTimes(1);
        expect(await s.current()).toMatchObject({ phase: 'restore_pending', restoredVolumeId: 'vol-22222222222222222',
            rebindDocument: null, rebindJobId: null, rebindExecutionArn: null });
        expect(s.started).toHaveLength(3);
        expect(pausedLines()).toEqual([]);
        expect(refusedReasons()).toEqual(['kill_switch']);
    });

    it('control: the same restored job rebinds once the pause is off', async () => {
        const { s, jobId } = await restoredAfterFailedLaunch();
        s.env.EZIL_AWS_KILL_SWITCH = '0';
        expect(await s.run('recover', jobId)).toMatchObject({ status: 202, body: { eligible: true, jobId, phase: 'rebind_pending', failureCode: null } });
        const job = await s.current();
        expect(job.rebindDocument).not.toBeNull();
        expect(s.started).toHaveLength(4);
        expect(s.executions.has(job.rebindExecutionArn!)).toBe(true);
        expect(pausedLines()).toEqual([]);
        expect(refusedReasons()).toEqual([]);
    });

    it('an undispatched retained launch (StartExecution outcome unknown) is refused by recover as writer_not_fenced, starting nothing', async () => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        vi.mocked(s.deps.starter.start).mockRejectedValueOnce(new Error('socket hang up'));
        expect(await s.launch(jobId)).toMatchObject({ status: 202,
            body: { eligible: false, jobId, phase: 'unconfirmed', failureCode: 'launch_unconfirmed' } });
        expect(pausedLines()).toEqual([line(s, 'admitted')]);
        const job = await s.current();
        expect(job.launchDocument).not.toBeNull();
        expect(s.executions.has(job.launchExecutionArn!)).toBe(false);
        const prep = preparationFor(job);
        expect(s.started.map(w => w.name)).toEqual([prep.name]);
        expect(s.deps.starter.start).toHaveBeenCalledTimes(2);

        info.mockClear();
        const admitRecovery = vi.spyOn(s.deps.store, 'admitRecovery'), admitRebind = vi.spyOn(s.deps.store, 'admitRebind');
        await expect(resumeImageRecovery(s.deps, job, true)).rejects.toThrow(/^writer_not_fenced$/);
        expect(await s.run('recover', jobId)).toMatchObject({ status: 409,
            body: { eligible: false, jobId, phase: 'unconfirmed', failureCode: 'writer_not_fenced' } });
        const after = await s.current();
        expect(after).toMatchObject({ phase: 'unconfirmed', failureCode: 'writer_not_fenced', snapshotId: job.snapshotId,
            launchDocument: job.launchDocument, recoveryDocument: null, rebindDocument: null });
        expect(admitRecovery).not.toHaveBeenCalled();
        expect(admitRebind).not.toHaveBeenCalled();
        expect(s.deps.starter.start).toHaveBeenCalledTimes(2);
        expect(s.started.map(w => w.name)).toEqual([prep.name]);
        expect(pausedLines()).toEqual([]);
    });
});
