/**
 * The staging owner update permit (aws-owner-update-permit.ts) through the real orchestrator and image job store: under
 * the AWS pause, only the permit's own automatic job (exact owner, computer, source allocation, lower and target) may be
 * reserved, admitted and dispatched, on a wall clock read under the admission lock. Everything else keeps the pause.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleImageRebase } from './aws-rebase-orchestrator';
import { nonceHashOf } from './aws-enroll';
import { automaticImageUpdateRollout } from './aws-auto-update';
import { OWNER_UPDATE_PERMIT_ENV, ownerUpdatePermitBindsPlacement, ownerUpdatePermitNames } from './aws-owner-update-permit';
import { parseEnrollmentUserData } from './aws-rebase-lease';
import { rebaseManifestSha256, rebaseReleaseCandidates } from './aws-rebase-release';
import { createImageJobStore } from './aws-rebase-store';
import { rebaseSetup } from './aws-rebase.test-support';

vi.mock('@/server/billing/deps', () => ({ getBillingDeps: vi.fn() }));

const STAGING_ENROLL = 'https://os-staging.ezil.work/api/compute/aws/enroll';
const OTHER = '00000000-0000-4000-a000-000000000002';

/** os-staging with the pause ON, the computer opted in, and a live permit for exactly this source and target. */
function permitSetup(options: { windowMs?: number } = {}) {
    const s = rebaseSetup();
    const env = s.env as Record<string, string | undefined>;
    Object.assign(env, { EZIL_AWS_ENROLL_URL: STAGING_ENROLL, EZIL_AWS_KILL_SWITCH: '1', EZIL_AWS_AUTO_REBASE: '1',
        EZIL_AWS_AUTO_REBASE_COMPUTER_IDS: s.source.computerId });
    let skew = 0;
    const wallClock = () => new Date(s.deps.now().getTime() + skew);
    s.deps.store = createImageJobStore(s.fake.db, env, async () => false, wallClock);
    const entry = (JSON.parse(env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS!) as Record<string, unknown>)[s.source.deployment.region];
    const target = rebaseReleaseCandidates(entry, s.source.fromDigest).target;
    const permit: Record<string, unknown> = { schemaVersion: 1, computerId: s.source.computerId, ownerUserId: s.owner,
        sourceGeneration: s.source.sourceGeneration, sourceLeaseEpoch: s.source.sourceLeaseEpoch,
        sourceFenceToken: s.source.sourceFenceToken, sourceLowerDigest: s.source.fromDigest,
        targetManifestSha256: rebaseManifestSha256(target),
        expiresAt: new Date(s.deps.now().getTime() + (options.windowMs ?? 3_600_000)).toISOString() };
    const apply = () => { env[OWNER_UPDATE_PERMIT_ENV] = JSON.stringify(permit); };
    apply();
    const advance = (ownerUserId = s.owner) => handleImageRebase(s.deps,
        { schemaVersion: 1, operation: 'prepare', computerId: s.source.computerId, jobId: null },
        { ownerUserId, allowStart: true, canBoot: async () => true });
    const toSnapshotReady = async () => {
        const first = await advance();
        await s.completePreparation();
        await advance();
        return first.body.jobId!;
    };
    return { ...s, env, permit, apply, advance, toSnapshotReady, setSkew: (ms: number) => { skew = ms; }, wallClock };
}

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('staging owner update permit: the automatic job under the AWS pause', () => {
    it('reserves, snapshots and launches exactly one job for the permitted owner, computer, source and target', async () => {
        const s = permitSetup();
        const first = await s.advance();
        expect(first.body).toMatchObject({ eligible: true, phase: 'fencing' });
        // A second click and a concurrent open join the same deterministic job; nothing else is dispatched.
        const [again, concurrent] = await Promise.all([s.advance(), s.advance()]);
        expect(again.body.jobId).toBe(first.body.jobId);
        expect(concurrent.body.jobId).toBe(first.body.jobId);
        expect(s.fake.imageJobs).toHaveLength(1);
        expect(s.started).toHaveLength(1);
        await s.completePreparation();
        expect((await s.advance()).body.phase).toBe('snapshot_ready');
        expect((await s.advance()).body.phase).toBe('launch_pending');
        expect(s.started).toHaveLength(2);
        const job = await s.current();
        // The launch is the ordinary data-preserving replace onto the same retained volume, from the verified snapshot.
        expect(job).toMatchObject({ sourceVolumeId: s.source.sourceVolumeId, fromDigest: s.source.fromDigest, snapshotId: 'snap-11111111111111111' });
        expect(s.fake.placements[0]).toMatchObject({ state: 'STARTING', volume_id: s.source.sourceVolumeId });
    });

    it('settles a launched job even after the permit expires: verification needs no permit', async () => {
        const s = permitSetup();
        await s.toSnapshotReady();
        await s.advance();
        await s.completeLaunch();
        s.setSkew(2 * 3_600_000);
        await s.run('verify');
        const job = await s.current();
        const lease = parseEnrollmentUserData(JSON.parse(job.launchDocument!).userData);
        const instanceId = s.provider.host!.instanceId;
        await s.store.enroll(job, { nonceHash: nonceHashOf(lease.nonce), instanceId, volumeId: job.sourceVolumeId, lowerImageDigest: job.toDigest }, s.deps.now());
        await s.store.finishEnroll(await s.current(), { instanceId, success: true }, s.deps.now());
        expect((await s.run('verify', job.jobId)).body).toMatchObject({ phase: 'succeeded', eligible: true });
        expect(s.started).toHaveLength(2);
    });

    it('without the permit the pause refuses before any reservation, snapshot or launch', async () => {
        const s = permitSetup();
        delete s.env[OWNER_UPDATE_PERMIT_ENV];
        expect((await s.advance()).body).toMatchObject({ jobId: null, failureCode: 'operator_required' });
        expect(s.fake.imageJobs).toHaveLength(0);
        expect(s.started).toHaveLength(0);
        expect(s.fake.placements[0]).toMatchObject({ state: 'STOPPED', image_upgrade_job_id: null });
    });

    const drift: [string, (p: Record<string, unknown>, env: Record<string, string | undefined>) => void][] = [
        ['another computer', p => { p.computerId = OTHER; }],
        ['another owner', p => { p.ownerUserId = OTHER; }],
        ['a different source generation', p => { p.sourceGeneration = (p.sourceGeneration as number) + 1; }],
        ['a different lease epoch', p => { p.sourceLeaseEpoch = (p.sourceLeaseEpoch as number) + 1; }],
        ['a different fence token', p => { p.sourceFenceToken = OTHER; }],
        ['another source lower', p => { p.sourceLowerDigest = `sha256:${'e'.repeat(64)}`; }],
        ['another target manifest', p => { p.targetManifestSha256 = 'f'.repeat(64); }],
        ['an expired window', p => { p.expiresAt = '2026-10-22T11:59:59.000Z'; }],
        ['a window over six hours', p => { p.expiresAt = '2026-10-22T18:00:00.001Z'; }],
        ['an unknown member', p => { p.allowRetainedTarget = true; }],
        ['a production enroll URL', (_p, env) => { env.EZIL_AWS_ENROLL_URL = 'https://os.ezil.work/api/compute/aws/enroll'; }],
        ['the computer outside the cohort', (_p, env) => { env.EZIL_AWS_AUTO_REBASE_COMPUTER_IDS = OTHER; }],
        ['automatic updates switched off', (_p, env) => { env.EZIL_AWS_AUTO_REBASE = '0'; }],
    ];
    it.each(drift)('refuses %s with no reservation or dispatch', async (_name, change) => {
        const s = permitSetup();
        change(s.permit, s.env);
        s.apply();
        expect((await s.advance()).body.jobId).toBeNull();
        expect(s.fake.imageJobs).toHaveLength(0);
        expect(s.started).toHaveLength(0);
    });

    it('a malformed permit is no permit', async () => {
        const s = permitSetup();
        for (const raw of ['', 'null', '{', JSON.stringify({ ...s.permit, schemaVersion: 2 }), JSON.stringify(s.permit).padEnd(1025, ' ')]) {
            s.env[OWNER_UPDATE_PERMIT_ENV] = raw;
            expect((await s.advance()).body.jobId).toBeNull();
        }
        expect(s.started).toHaveLength(0);
    });

    it('is never another owner\'s: the engine refuses a different owner before any reservation', async () => {
        const s = permitSetup();
        expect((await s.advance(OTHER)).body.jobId).toBeNull();
        expect(s.started).toHaveLength(0);
    });

    it('an expiry at snapshot_ready refuses the launch: no instance, the source volume untouched, the snapshot kept', async () => {
        const s = permitSetup();
        const jobId = await s.toSnapshotReady();
        s.setSkew(3_600_000);
        expect((await s.advance()).body).toMatchObject({ jobId, phase: 'snapshot_ready', failureCode: 'operator_required' });
        expect(s.started).toHaveLength(1);
        expect(s.fake.placements[0]).toMatchObject({ state: 'STOPPED', volume_id: s.source.sourceVolumeId, lifecycle_job_id: null });
        expect((await s.current()).snapshotId).toBe('snap-11111111111111111');
    });

    it('an expiry crossed while waiting for the admission lock is judged on the wall clock read under it', async () => {
        const s = permitSetup({ windowMs: 61_000 });
        await s.toSnapshotReady();
        // The business clock (deps.now) is still inside the window; the wall clock read under the lock is not.
        s.setSkew(1_000);
        expect((await s.advance()).body.failureCode).toBe('operator_required');
        expect(s.started).toHaveLength(1);
    });

    it('a first StartExecution re-checks the window under the lock; one already started is not judged by it', async () => {
        const s = permitSetup();
        await s.toSnapshotReady();
        await s.advance();
        const j = await s.current();
        const launch = { computerId: j.computerId, imageJobId: j.jobId, imageJobPhase: 'launch' as const, jobId: j.launchJobId!,
            leaseEpoch: j.targetLeaseEpoch!, digest: j.launchDigest! };
        expect(await s.deps.store.authority(launch, s.deps.now(), true)).toBe(true);
        s.setSkew(3_600_000);
        expect(await s.deps.store.authority(launch, s.deps.now(), true)).toBe(false);
        expect(await s.deps.store.authority(launch, s.deps.now())).toBe(true);
        delete s.env[OWNER_UPDATE_PERMIT_ENV];
        s.setSkew(0);
        expect(await s.deps.store.authority(launch, s.deps.now(), true)).toBe(false);
    });

    it('the launch dispatch keeps the two-minute enrollment runway on the same wall clock read', async () => {
        const s = permitSetup();
        await s.toSnapshotReady();
        await s.advance();
        const j = await s.current();
        const launch = { computerId: j.computerId, imageJobId: j.jobId, imageJobPhase: 'launch' as const, jobId: j.launchJobId!,
            leaseEpoch: j.targetLeaseEpoch!, digest: j.launchDigest! };
        s.setSkew(480_000);
        expect(await s.deps.store.authority(launch, s.deps.now(), true)).toBe(false);
        s.setSkew(479_000);
        expect(await s.deps.store.authority(launch, s.deps.now(), true)).toBe(true);
    });

    it('an operator job never gets the exception: its launch still meets the pause', async () => {
        const s = permitSetup();
        await s.run('prepare');
        await s.completePreparation();
        await s.run('prepare', (await s.current()).jobId);
        const jobId = (await s.current()).jobId;
        expect((await s.run('launch', jobId)).body.failureCode).toBe('operator_required');
        expect(s.started).toHaveLength(1);
    });

    it('other admission reasons still refuse under the permit', async () => {
        const s = permitSetup();
        await s.toSnapshotReady();
        s.env.EZIL_AWS_USER_MONTHLY_HOURS = '0';
        expect((await s.advance()).body.failureCode).toBe('operator_required');
        expect(s.started).toHaveLength(1);
    });

    it('with the pause off the permit changes nothing', async () => {
        const s = permitSetup();
        s.env.EZIL_AWS_KILL_SWITCH = '0';
        s.permit.computerId = OTHER;
        s.apply();
        expect((await s.advance()).body).toMatchObject({ eligible: true, phase: 'fencing' });
        await s.completePreparation();
        await s.advance();
        expect((await s.advance()).body.phase).toBe('launch_pending');
        expect(ownerUpdatePermitNames(s.env, OTHER, s.owner, s.deps.now())).toBe(false);
    });
});

describe('staging owner update permit: the Settings join is bound to the job it read', () => {
    /** Settings' join after `ownedAutomaticJob` read `expectedJobId`: allowStart false, bound to that id. */
    const join = (s: ReturnType<typeof permitSetup>, expectedJobId: string) => handleImageRebase(s.deps,
        { schemaVersion: 1, operation: 'prepare', computerId: s.source.computerId, jobId: null },
        { ownerUserId: s.owner, allowStart: false, expectedJobId, canBoot: async () => true });
    const VANISHED = '00000000-0000-4000-a000-0000000000aa';

    it('a bound job that vanished never becomes a new reservation, with the permit live, stale or gone', async () => {
        const s = permitSetup();
        for (const stage of ['live', 'expired', 'gone'] as const) {
            if (stage === 'expired') s.setSkew(2 * 3_600_000);
            if (stage === 'gone') delete s.env[OWNER_UPDATE_PERMIT_ENV];
            expect((await join(s, VANISHED)).body).toMatchObject({ jobId: null, phase: null });
        }
        expect(s.fake.imageJobs).toHaveLength(0);
        expect(s.started).toHaveLength(0);
        expect(s.fake.placements[0]).toMatchObject({ state: 'STOPPED', image_upgrade_job_id: null });
    });

    it('a different job holding the computer after detection is never advanced by the stale binding', async () => {
        const s = permitSetup();
        await s.toSnapshotReady();
        const held = await s.current();
        // The join read some earlier job; the computer is now held by `held`, which is ready to launch.
        expect((await join(s, VANISHED)).body).toMatchObject({ jobId: null, failureCode: 'source_identity_mismatch' });
        expect(s.started).toHaveLength(1);
        expect(await s.current()).toMatchObject({ jobId: held.jobId, phase: 'snapshot_ready', launchDocument: null });
        expect(s.fake.imageJobs).toHaveLength(1);
        // Bound to the job actually holding the computer, the same join advances it (the permitted launch).
        expect((await join(s, held.jobId)).body).toMatchObject({ jobId: held.jobId, phase: 'launch_pending' });
        expect(s.started).toHaveLength(2);
    });

    it('an expired permit stops the bound job at snapshot_ready; a fresh permit for the same allocation resumes that same job', async () => {
        const s = permitSetup();
        const jobId = await s.toSnapshotReady();
        s.permit.expiresAt = new Date(s.wallClock().getTime() - 1).toISOString();
        s.apply();
        expect((await join(s, jobId)).body).toMatchObject({ jobId, phase: 'snapshot_ready', failureCode: 'operator_required' });
        expect(s.started).toHaveLength(1);
        // Same-job reauthorization: the operator stages a fresh permit, same fields, a new expiry within six hours.
        s.permit.expiresAt = new Date(s.wallClock().getTime() + 3_600_000).toISOString();
        s.apply();
        expect((await join(s, jobId)).body).toMatchObject({ jobId, phase: 'launch_pending' });
        expect(s.started).toHaveLength(2);
        expect(s.fake.imageJobs).toHaveLength(1);
    });
});

describe('staging owner update permit: Settings\' preflight never advises a Stop the permit could not carry', () => {
    it('binds only the exact STOPPED placement: its allocation and recorded lower, live', () => {
        const s = permitSetup();
        const p = { computerId: s.source.computerId, ownerUserId: s.owner, state: 'STOPPED', generation: s.source.sourceGeneration,
            leaseEpoch: s.source.sourceLeaseEpoch, fenceToken: s.source.sourceFenceToken as string | null,
            region: s.source.deployment.region as string | null };
        const now = s.deps.now();
        expect(ownerUpdatePermitBindsPlacement(s.env, p, s.source.fromDigest, now)).toBe(true);
        for (const drift of [{ state: 'RUNNING' }, { ownerUserId: OTHER }, { computerId: OTHER }, { generation: p.generation + 1 },
            { leaseEpoch: p.leaseEpoch + 1 }, { fenceToken: OTHER }, { fenceToken: null }])
            expect(ownerUpdatePermitBindsPlacement(s.env, { ...p, ...drift }, s.source.fromDigest, now)).toBe(false);
        expect(ownerUpdatePermitBindsPlacement(s.env, p, `sha256:${'e'.repeat(64)}`, now)).toBe(false);
        expect(ownerUpdatePermitBindsPlacement(s.env, p, null, now)).toBe(false);
        expect(ownerUpdatePermitBindsPlacement(s.env, p, s.source.fromDigest, new Date(now.getTime() + 3_600_000))).toBe(false);
        expect(ownerUpdatePermitBindsPlacement(s.env, { ...p, region: null }, s.source.fromDigest, now)).toBe(false);
        s.env.EZIL_AWS_KILL_SWITCH = '0';
        expect(ownerUpdatePermitBindsPlacement(s.env, p, s.source.fromDigest, now)).toBe(false);
    });

    it('a wrong target manifest, or registry drift away from it, never binds (read-only status stays paused)', () => {
        const s = permitSetup();
        const p = { computerId: s.source.computerId, ownerUserId: s.owner, state: 'STOPPED', generation: s.source.sourceGeneration,
            leaseEpoch: s.source.sourceLeaseEpoch, fenceToken: s.source.sourceFenceToken as string | null, region: s.source.deployment.region as string | null };
        const now = s.deps.now();
        s.permit.targetManifestSha256 = 'f'.repeat(64);
        s.apply();
        expect(ownerUpdatePermitBindsPlacement(s.env, p, s.source.fromDigest, now)).toBe(false);
        // The permit is right but the live registry no longer resolves this lower to its target.
        const good = permitSetup();
        const map = JSON.parse(good.env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS!) as Record<string, { releases: unknown[] }>;
        map[good.source.deployment.region]!.releases = map[good.source.deployment.region]!.releases.slice(0, 1);
        good.env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS = JSON.stringify(map);
        expect(ownerUpdatePermitBindsPlacement(good.env, { ...p, computerId: good.source.computerId, ownerUserId: good.owner },
            good.source.fromDigest, good.deps.now())).toBe(false);
    });
});

describe('staging owner update permit: the rollout classification', () => {
    function stub(permit: Record<string, unknown>) {
        vi.stubEnv('EZIL_AWS_COMPUTERS_ENABLED', '1');
        vi.stubEnv('AWS_MAX_RUNNING', '20'); vi.stubEnv('AWS_REGIONS', 'ap-south-1'); vi.stubEnv('EZIL_AWS_MAX_RUNNING_AP_SOUTH_1', '20');
        vi.stubEnv('EZIL_AWS_USER_MONTHLY_HOURS', '100'); vi.stubEnv('EZIL_AWS_GLOBAL_MONTHLY_HOURS', '600');
        vi.stubEnv('EZIL_AWS_USER_MONTHLY_EGRESS_GB', '50'); vi.stubEnv('EZIL_AWS_GLOBAL_MONTHLY_EGRESS_GB', '200');
        vi.stubEnv('EZIL_AWS_ENROLL_URL', STAGING_ENROLL); vi.stubEnv('EZIL_AWS_KILL_SWITCH', '1');
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1'); vi.stubEnv('EZIL_AWS_AUTO_REBASE_COMPUTER_IDS', permit.computerId as string);
        vi.stubEnv(OWNER_UPDATE_PERMIT_ENV, JSON.stringify(permit));
    }

    it('lifts the pause only for the permit\'s owner asking first-party', () => {
        const s = permitSetup();
        s.permit.expiresAt = new Date(Date.now() + 3_600_000).toISOString();
        stub(s.permit);
        expect(automaticImageUpdateRollout(s.source.computerId)).toBe('paused');
        expect(automaticImageUpdateRollout(s.source.computerId, OTHER)).toBe('paused');
        expect(automaticImageUpdateRollout(s.source.computerId, s.owner)).toBe('offered');
        vi.stubEnv(OWNER_UPDATE_PERMIT_ENV, JSON.stringify({ ...s.permit, expiresAt: new Date(Date.now() - 1).toISOString() }));
        expect(automaticImageUpdateRollout(s.source.computerId, s.owner)).toBe('paused');
    });
});
