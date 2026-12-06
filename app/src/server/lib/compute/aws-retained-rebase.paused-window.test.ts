import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAwsEnrollment } from './aws-enroll';
import { parseEnrollmentUserData } from './aws-rebase-lease';
import { PAUSED_RETAINED_LAUNCH_MAX_MS } from './aws-retained-rebase';
import { pausedRetainedSetup } from './aws-retained-rebase.paused.test-support';

// Enrollment (test 3 only) verifies an instance identity signature; the window under test never reaches it.
vi.mock('./aws-identity', () => ({ readIdentityCertificate: () => 'test-certificate', verifyIdentitySignature: () => ({ ok: true }) }));

type Setup = ReturnType<typeof pausedRetainedSetup>;
/** The enrollment runway the orchestrator requires on its business clock before a launch StartExecution. */
const RUNWAY_MS = 120_000;

beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

/** Outcomes of the `aws-retained-paused-launch` log lines, in order, after checking each line's shape. */
function pausedOutcomes(s: Setup): string[] {
    return vi.mocked(console.info).mock.calls.flatMap(([line]) => {
        let parsed: unknown;
        try { parsed = JSON.parse(String(line)); } catch { return []; }
        const entry = parsed as { event?: string; computer?: string; outcome?: string };
        if (entry?.event !== 'aws-retained-paused-launch') return [];
        expect(entry).toEqual({ event: 'aws-retained-paused-launch', computer: s.source.computerId.slice(0, 8), outcome: entry.outcome });
        return [entry.outcome!];
    });
}

const startedArns = (s: Setup) => s.started.map(x => x.stateMachineArn);
const preparationOnly = (s: Setup) => [s.retainedDeployment.preparationStateMachineVersionArn];
const preparationAndLaunch = (s: Setup) => [s.retainedDeployment.preparationStateMachineVersionArn, s.retainedDeployment.stateMachineVersionArn];
const expiresAt = (s: Setup) => Date.parse(s.approval.pausedLaunchExpiresAt as string);

/** Re-signs this hop's paused window to end `ms` after the store's wall clock now (the fixture's window counts from setup). */
function expireIn(s: Setup, ms: number) {
    s.approval.pausedLaunchExpiresAt = new Date(s.wallClock().getTime() + ms).toISOString();
    s.apply();
}

/** The launch's enrollment permit expiry, from the persisted launch document's user data. */
async function permitExpiresAt(s: Setup) {
    const job = await s.current();
    return Date.parse(parseEnrollmentUserData(JSON.parse(job.launchDocument!).userData).rebasePermit!.expiresAt);
}

/**
 * Runs `between` once, after admission persisted the launch document and before the launch StartExecution: a first
 * launch re-describes the snapshot exactly there (the earlier describe, before admission, sees no launch document).
 * The orchestrator holds no lock across this provider call.
 */
function afterAdmission(s: Setup, between: () => Promise<void>) {
    let fired = false;
    vi.mocked(s.deps.describer.describeSnapshot).mockImplementation(async () => {
        if (!fired && (await s.current()).launchDocument) { fired = true; await between(); }
        return s.provider.snapshot;
    });
}

describe('paused retained launch: admission judges pausedLaunchExpiresAt on the under-lock wall clock', () => {
    it.each([
        { name: 'wall clock crosses expiry during the lock wait', windowMs: 60_000, skewMs: 60_001, admitted: false },
        { name: 'wall clock reaches expiry exactly (wall == expiresAt)', windowMs: 60_000, skewMs: 60_000, admitted: false },
        { name: 'control: wall clock stays 1 ms inside the window', windowMs: 60_000, skewMs: 59_999, admitted: true },
        { name: 'expiry more than 6 h ahead of the wall clock', windowMs: PAUSED_RETAINED_LAUNCH_MAX_MS + 1, skewMs: 0, admitted: false },
        { name: 'control: expiry exactly 6 h ahead of the wall clock', windowMs: PAUSED_RETAINED_LAUNCH_MAX_MS, skewMs: 0, admitted: true },
    ])('$name', async ({ windowMs, skewMs, admitted }) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        expireIn(s, windowMs);
        // The window is open on the business clock when the launch request starts.
        expect(expiresAt(s)).toBeGreaterThan(s.deps.now().getTime());

        const release = await s.holdAdmissionLock();
        let settled = false;
        const pending = s.launch(jobId).finally(() => { settled = true; });
        s.setSkew(skewMs);
        await new Promise(resolve => setImmediate(resolve));
        expect(settled).toBe(false);
        await release();
        const response = await pending;

        const job = await s.current();
        if (admitted) {
            expect(response).toMatchObject({ status: 202, body: { jobId, phase: 'launch_pending', eligible: true, failureCode: null } });
            expect(job.phase).toBe('launch_pending');
            expect(job.launchDocument).not.toBeNull();
            expect(startedArns(s)).toEqual(preparationAndLaunch(s));
            expect(pausedOutcomes(s)).toEqual(['admitted']);
        } else {
            expect(response).toMatchObject({ status: 409, body: { jobId, phase: 'snapshot_ready', eligible: false, failureCode: 'operator_required' } });
            expect(job).toMatchObject({ phase: 'snapshot_ready', launchDocument: null });
            expect(s.fake.placements[0]!.state).toBe('STOPPED');
            expect(startedArns(s)).toEqual(preparationOnly(s));
            expect(pausedOutcomes(s)).toEqual(['not_held']);
        }
    });
});

describe('paused retained launch: an admitted launch with no execution needs the live window at first dispatch', () => {
    it.each([
        { name: 'refuses when the wall clock crosses expiry between admission and the launch StartExecution', crosses: true },
        { name: 'control: dispatches when the wall clock stays 1 ms inside the window at that point', crosses: false },
    ])('$name', async ({ crosses }) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        // Short window, so expiry falls well inside the enrollment permit: only the window can refuse here.
        expireIn(s, 120_000);
        const sourceVolume = structuredClone(s.provider.volume);
        let wallRunway = Number.NaN;
        afterAdmission(s, async () => {
            s.setSkew(expiresAt(s) - s.deps.now().getTime() + (crosses ? 1 : -1));
            wallRunway = await permitExpiresAt(s) - s.wallClock().getTime();
        });

        const response = await s.launch(jobId);
        expect(wallRunway).toBeGreaterThan(RUNWAY_MS);
        expect(pausedOutcomes(s)).toEqual(['admitted']);
        const job = await s.current();
        expect(job.launchDocument).not.toBeNull();
        if (crosses) {
            expect(response).toMatchObject({ status: 409, body: { jobId, phase: 'unconfirmed', eligible: false, failureCode: 'authority_revoked' } });
            expect(job).toMatchObject({ phase: 'unconfirmed', failureCode: 'authority_revoked' });
            expect(startedArns(s)).toEqual(preparationOnly(s));
            expect(s.executions.has(job.launchExecutionArn!)).toBe(false);
            expect(s.provider.volume).toEqual(sourceVolume);
        } else {
            expect(response).toMatchObject({ status: 202, body: { jobId, phase: 'launch_pending', eligible: true, failureCode: null } });
            expect(startedArns(s)).toEqual(preparationAndLaunch(s));
        }
    });

    it.each([
        { name: 'refuses a retry of a persisted, undispatched launch after expiry on the wall clock', expired: true },
        { name: 'control: the same retry inside the window dispatches', expired: false },
    ])('$name', async ({ expired }) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        expireIn(s, 120_000);
        vi.mocked(s.deps.starter.start).mockImplementationOnce(async () => { throw new Error('transport'); });

        const first = await s.launch(jobId);
        expect(first).toMatchObject({ status: 202, body: { jobId, phase: 'unconfirmed', eligible: false, failureCode: 'launch_unconfirmed' } });
        const persisted = await s.current();
        expect(persisted.launchDocument).not.toBeNull();
        expect(s.executions.has(persisted.launchExecutionArn!)).toBe(false);
        expect(startedArns(s)).toEqual(preparationOnly(s));
        expect(pausedOutcomes(s)).toEqual(['admitted']);

        const permit = await permitExpiresAt(s);
        s.advance(30_000);
        if (expired) s.setSkew(expiresAt(s) - s.deps.now().getTime() + 1);
        expect(s.wallClock().getTime() >= expiresAt(s)).toBe(expired);
        // Both clocks are still well inside the enrollment runway: only the window decides.
        expect(permit - s.deps.now().getTime()).toBeGreaterThan(RUNWAY_MS);
        expect(permit - s.wallClock().getTime()).toBeGreaterThan(RUNWAY_MS);

        const sourceVolume = structuredClone(s.provider.volume);
        const retry = await s.launch(jobId);
        const job = await s.current();
        expect(job.launchDocument).toBe(persisted.launchDocument);
        // The retry makes no new admission decision: it is judged at dispatch only.
        expect(pausedOutcomes(s)).toEqual(['admitted']);
        if (expired) {
            expect(retry).toMatchObject({ status: 409, body: { jobId, phase: 'unconfirmed', eligible: false, failureCode: 'authority_revoked' } });
            expect(job).toMatchObject({ phase: 'unconfirmed', failureCode: 'authority_revoked' });
            expect(startedArns(s)).toEqual(preparationOnly(s));
            expect(s.executions.has(job.launchExecutionArn!)).toBe(false);
            expect(s.provider.volume).toEqual(sourceVolume);
        } else {
            expect(retry.status).toBe(202);
            expect(startedArns(s)).toEqual(preparationAndLaunch(s));
            expect(s.executions.has(job.launchExecutionArn!)).toBe(true);
        }
    });
});

/** A successful enrollment of the launched host (the existing orchestrator-test shape). */
async function enroll(s: Setup) {
    const j = await s.current();
    const lease = parseEnrollmentUserData(JSON.parse(j.launchDocument!).userData);
    const body = { computerId: j.computerId, generation: j.targetGeneration, leaseEpoch: j.targetLeaseEpoch, nonce: lease.nonce,
        identityDocument: JSON.stringify({ accountId: s.retainedDeployment.accountId, region: j.region, instanceId: s.provider.host!.instanceId,
            instanceType: 'm6i.large', availabilityZone: 'ap-south-1a' }), signature: 'x'.repeat(16), lowerImageDigest: j.toDigest };
    const tunnels = { createTunnel: vi.fn(async () => ({ ok: true as const, tunnelToken: 'test-tunnel-token' })), deleteTunnel: vi.fn() };
    return handleAwsEnrollment({ db: s.fake.db, env: s.env, now: s.deps.now, describer: s.deps.describer, tunnels,
        controlKeySecret: 'test-only-secret' }, body);
}

/** Launch inside the window, move both clocks 150 s on (past a 120 s window, inside the 10-minute permit), then reconcile. */
async function launchedThenReconciled(windowMs: number) {
    const s = pausedRetainedSetup();
    const jobId = await s.toSnapshotReady();
    expireIn(s, windowMs);
    expect((await s.launch(jobId)).body).toMatchObject({ phase: 'launch_pending', eligible: true, failureCode: null });
    const permit = await permitExpiresAt(s);
    s.advance(150_000);
    const now = s.deps.now();
    expect(s.wallClock().getTime() - now.getTime()).toBe(0);
    expect(permit - s.wallClock().getTime()).toBeGreaterThan(RUNWAY_MS);

    const j = await s.current();
    const tuple = { computerId: j.computerId, imageJobId: j.jobId, imageJobPhase: 'launch' as const, jobId: j.launchJobId!,
        leaseEpoch: j.targetLeaseEpoch!, digest: j.launchDigest! };
    const callback = await s.deps.store.authority(tuple, now);
    const dispatch = await s.deps.store.authority(tuple, now, true);

    await s.completeLaunch();
    const verifying = await s.verify(jobId);
    const enrolled = await enroll(s);
    const verified = await s.verify(jobId);
    return { pastExpiry: s.wallClock().getTime() > expiresAt(s), callback, dispatch, enrolledStatus: enrolled.status,
        responses: [verifying, verified], started: startedArns(s), expectedStarted: preparationAndLaunch(s),
        finalPhase: (await s.store.read(jobId))!.phase };
}

describe('paused retained launch: executions already started continue after expiry', () => {
    it('reconciles a dispatched launch after both clocks pass pausedLaunchExpiresAt exactly as with the window open', async () => {
        const expired = await launchedThenReconciled(120_000);
        const open = await launchedThenReconciled(3_600_000);

        expect(expired.pastExpiry).toBe(true);
        expect(open.pastExpiry).toBe(false);
        // A running execution's callback authority (no dispatch) holds after expiry; a first dispatch would not.
        expect(expired).toMatchObject({ callback: true, dispatch: false });
        expect(open).toMatchObject({ callback: true, dispatch: true });

        expect(open.responses.map(r => [r.status, r.body.phase, r.body.failureCode])).toEqual([[202, 'verifying', null], [200, 'succeeded', null]]);
        expect(expired.responses).toEqual(open.responses);
        expect(expired.enrolledStatus).toBe(open.enrolledStatus);
        expect(expired.finalPhase).toBe('succeeded');
        expect(open.finalPhase).toBe('succeeded');
        expect(expired.started).toEqual(expired.expectedStarted);
        expect(open.started).toEqual(open.expectedStarted);
    });
});

describe('paused retained launch: first dispatch needs the enrollment runway on the under-lock wall clock', () => {
    it.each([
        { name: 'refuses with exactly 120000 ms of permit left on the wall clock', remainingMs: 120_000, pause: '1', dispatched: false },
        { name: 'dispatches with 120001 ms of permit left on the wall clock', remainingMs: 120_001, pause: '1', dispatched: true },
        { name: 'control: pause off, the same 120000 ms wall skew still dispatches on the ordinary path', remainingMs: 120_000, pause: '0', dispatched: true },
    ])('$name', async ({ remainingMs, pause, dispatched }) => {
        const s = pausedRetainedSetup();
        const jobId = await s.toSnapshotReady();
        s.env.EZIL_AWS_KILL_SWITCH = pause;
        let businessRunway = Number.NaN, wallRunway = Number.NaN;
        afterAdmission(s, async () => {
            const permit = await permitExpiresAt(s);
            s.setSkew(permit - remainingMs - s.deps.now().getTime());
            businessRunway = permit - s.deps.now().getTime();
            wallRunway = permit - s.wallClock().getTime();
        });
        const sourceVolume = structuredClone(s.provider.volume);

        const response = await s.launch(jobId);
        // The orchestrator's pre-check on the business clock passes; the wall clock has exactly `remainingMs` left.
        expect(businessRunway).toBeGreaterThan(RUNWAY_MS);
        expect(wallRunway).toBe(remainingMs);
        // The paused window itself is still open on the wall clock: only the runway decides.
        expect(s.wallClock().getTime()).toBeLessThan(expiresAt(s));
        expect(pausedOutcomes(s)).toEqual(pause === '1' ? ['admitted'] : []);

        const job = await s.current();
        expect(job.launchDocument).not.toBeNull();
        if (dispatched) {
            expect(response).toMatchObject({ status: 202, body: { jobId, phase: 'launch_pending', eligible: true, failureCode: null } });
            expect(startedArns(s)).toEqual(preparationAndLaunch(s));
        } else {
            expect(response).toMatchObject({ status: 409, body: { jobId, phase: 'unconfirmed', eligible: false, failureCode: 'authority_revoked' } });
            expect(job).toMatchObject({ phase: 'unconfirmed', failureCode: 'authority_revoked' });
            expect(startedArns(s)).toEqual(preparationOnly(s));
            expect(s.executions.has(job.launchExecutionArn!)).toBe(false);
            expect(s.provider.volume).toEqual(sourceVolume);
        }
    });
});
