/**
 * Settings' computer update status/request (`ownerImageUpdate`): the frozen wire contract mapped from placement reads,
 * the read-only preflight (rollout gate, busy work, release eligibility, plan), the job store (read only) and the
 * guarded automatic engine (`advanceStagingImageJob`), all mocked at their seams.
 */
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const U = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;

const h = vi.hoisted(() => ({
    provider: 'aws-ec2' as string | null,
    placement: null as Record<string, unknown> | null,
    readError: null as Error | null,
    recorded: null as string | null,
    deployments: { ok: true, deployments: {} } as unknown,
    offered: true,
    paused: false,
    plan: vi.fn(),
    release: vi.fn(),
    meta: vi.fn(),
    job: null as Record<string, unknown> | null,
    automatic: true,
    advance: vi.fn(),
    inspect: vi.fn(),
    rolloutArgs: [] as unknown[][],
}));

vi.mock('@/server/lib/compute/placement', async original => ({
    ...await original<Record<string, unknown>>(),
    readPlacementProvider: async () => h.provider,
    readPlacement: async () => {
        if (h.readError) throw h.readError;
        return { provider: 'aws-ec2', store: 'ebs', record: h.placement };
    },
    readRecordedLowerDigest: async () => h.recorded,
}));
vi.mock('@/server/lib/compute/aws-intent', async original => ({
    ...await original<Record<string, unknown>>(),
    readLifecycleDeployments: () => h.deployments,
}));
vi.mock('@/server/lib/compute/aws-rebase-release', async original => ({
    ...await original<Record<string, unknown>>(),
    rebaseReleaseCandidates: (...args: unknown[]) => h.release('candidates', ...args),
    resolveRebaseReleases: (...args: unknown[]) => h.release('resolve', ...args),
}));
vi.mock('@/server/lib/compute/progress', async original => ({
    ...await original<Record<string, unknown>>(),
    readComputerMeta: h.meta,
}));
vi.mock('@/server/lib/compute/aws-auto-update', () => ({
    advanceStagingImageJob: h.advance,
    automaticImageUpdateOffered: () => h.offered,
    automaticImageUpdateRollout: (...args: unknown[]) => {
        h.rolloutArgs.push(args);
        return h.offered ? 'offered' : h.paused ? 'paused' : 'not_offered';
    },
    automaticImageUpdatePlanAllows: h.plan,
}));
vi.mock('@/server/lib/compute/aws-rebase-store', () => ({ createImageJobStore: () => ({ inspect: h.inspect }) }));
vi.mock('@/server/lib/compute/aws-rebase-orchestrator', async original => ({
    hasImageSourceIdentity: (await original<typeof import('./aws-rebase-orchestrator')>()).hasImageSourceIdentity,
    isAutomaticImageJob: () => h.automatic,
}));

import { ImageJobConflictError, PlacementOwnerError } from '@/server/lib/compute/placement';
import { ownerImageUpdate } from './owner-image-update';

const db = {} as never;
const reply = (status: number, body: { jobId?: string | null; phase?: string | null; eligible?: boolean; failureCode?: string | null }) => ({
    status, body: { schemaVersion: 1, computerId: C, jobId: null, phase: null, eligible: false, failureCode: null, ...body } });
const base = { ok: true, computerId: C, provider: 'aws-ec2', restartRequired: false, reason: null, percent: null, stage: null };
const RUNNING_TRANSITION = { v: 1, transitionId: JOB, requestId: 'restart-0001', kind: 'restart', computerId: C, userId: U, current: 'std-2',
    target: 'std-2', phase: 'stopping', reason: null, fromGeneration: 3, fromLeaseEpoch: 7, requestedAt: new Date().toISOString(),
    stoppingAt: new Date().toISOString(), wakingAt: null, endedAt: null };

beforeEach(() => {
    vi.stubEnv('EZIL_AWS_COMPUTERS_ENABLED', '1');
    h.provider = 'aws-ec2'; h.readError = null; h.recorded = OLD; h.offered = true; h.paused = false; h.job = null; h.automatic = true;
    h.placement = { computerId: C, ownerUserId: U, provider: 'aws-ec2', state: 'STOPPED', region: 'ap-south-1', lifecycleJobId: null,
        instanceType: 'm6i.large', generation: 3, leaseEpoch: 7, instanceId: 'i-0123456789abcdef0', volumeId: 'vol-0123456789abcdef0',
        fsUuid: '44444444-4444-4444-8444-444444444444', fenceToken: '55555555-5555-4555-8555-555555555555' };
    h.deployments = { ok: true, deployments: { 'ap-south-1': { region: 'ap-south-1', lowerImageDigest: NEW } } };
    h.release.mockReset().mockImplementation((kind: string) => (kind === 'candidates' ? { sources: [{ amiId: 'ami-1' }] } : {}));
    h.plan.mockReset().mockResolvedValue(true);
    h.meta.mockReset().mockResolvedValue({ transition: null, opening: null });
    h.advance.mockReset().mockResolvedValue(null);
    h.inspect.mockReset().mockImplementation(async () => ({ placement: h.placement, job: h.job }));
});

describe('status (GET): read only, never advances the engine', () => {
    it('a Cloudflare computer starts on the Worker\'s current image: unavailable', async () => {
        h.provider = null;
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, provider: 'cloudflare', state: 'unavailable', reason: 'cloudflare_current_on_start' });
        h.provider = 'cloudflare';
        expect(await ownerImageUpdate(db, C, U, true)).toMatchObject({ provider: 'cloudflare', state: 'unavailable' });
        expect(h.advance).not.toHaveBeenCalled();
    });

    it('the recorded lower equals the deployment\'s, or no lower is pinned: up_to_date', async () => {
        h.recorded = NEW;
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'up_to_date' });
        h.recorded = OLD;
        h.deployments = { ok: true, deployments: { 'ap-south-1': { region: 'ap-south-1' } } };
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'up_to_date' });
        expect(h.advance).not.toHaveBeenCalled();
    });

    it('a STOPPED, idle, eligible computer on an older lower is available with no restart needed', async () => {
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'available' });
        expect(h.plan).toHaveBeenCalledExactlyOnceWith(C, U, 'm6i.large', { freshStart: true });
        expect(h.advance).not.toHaveBeenCalled();
    });

    it('a RUNNING eligible computer is available once stopped (stop_required)', async () => {
        h.placement = { ...h.placement, state: 'RUNNING' };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'available', restartRequired: true, reason: 'stop_required' });
    });

    it('a job in flight is reported from the job store only (no dispatch, no preflight)', async () => {
        h.readError = new ImageJobConflictError();
        h.job = { jobId: JOB, ownerUserId: U, phase: 'launch_pending', failureCode: null, recoveryDocument: null };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'updating', percent: 40, stage: 'starting_computer' });
        h.job = { ...h.job, phase: 'unconfirmed', failureCode: 'launch_unconfirmed' };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'updating' });
        h.job = { ...h.job, phase: 'failed', failureCode: 'launch_failed' };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'failed', reason: 'launch_failed' });
        expect(h.advance).not.toHaveBeenCalled();
        expect(h.plan).not.toHaveBeenCalled();
    });
});

describe('fail-closed preflight: never available (and never a Stop advertised) unless eligible, for GET and POST, STOPPED and RUNNING', () => {
    const blocked = async (reason: string) => {
        for (const state of ['STOPPED', 'RUNNING']) {
            h.placement = { ...h.placement, state };
            for (const request of [false, true]) expect(await ownerImageUpdate(db, C, U, request)).toEqual({ ...base, state: 'unavailable', reason });
        }
        expect(h.advance).not.toHaveBeenCalled();
    };

    it('rollout gates closed (not staging, not opted in, not in the cohort): update_not_offered', async () => {
        h.offered = false;
        await blocked('update_not_offered');
    });

    it('only the kill switch closed after a lower mismatch: updates_paused, before predecessor or plan', async () => {
        h.offered = false; h.paused = true;
        await blocked('updates_paused');
        // Admission is checked first: a pause never says the release or the plan passed.
        expect(h.release).not.toHaveBeenCalled();
        expect(h.plan).not.toHaveBeenCalled();
    });

    it('a pause is never reported for a computer that needs no update (no proven mismatch): up_to_date', async () => {
        h.offered = false; h.paused = true; h.recorded = NEW;
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'up_to_date' });
    });

    it('the pause discriminator never makes an update offered: paused with the gate otherwise open is still never available', async () => {
        h.offered = false; h.paused = true;
        for (const request of [false, true]) expect(await ownerImageUpdate(db, C, U, request)).toMatchObject({ state: 'unavailable', reason: 'updates_paused' });
        expect(h.advance).not.toHaveBeenCalled();
    });

    it('an unrecorded lower proves no older release: paused, update_unsupported (never updates_paused), never available', async () => {
        h.recorded = null; h.offered = false; h.paused = true;
        await blocked('update_unsupported');
        expect(h.release).not.toHaveBeenCalled();
        expect(h.plan).not.toHaveBeenCalled();
    });

    it('an unrecorded lower, offered: busy keeps its precedence, then the source check refuses it (update_unsupported)', async () => {
        // The real candidates rule (aws-rebase-release.ts) throws source_digest_unknown for a null lower.
        h.release.mockImplementation((kind: string, _entry: unknown, lower: unknown) => {
            if (kind === 'candidates' && lower === null) throw new Error('source_digest_unknown');
            return kind === 'candidates' ? { sources: [{ amiId: 'ami-1' }] } : {};
        });
        h.recorded = null;
        h.placement = { ...h.placement, lifecycleJobId: JOB };
        for (const request of [false, true]) expect(await ownerImageUpdate(db, C, U, request)).toEqual({ ...base, state: 'unavailable', reason: 'computer_busy' });
        expect(h.release).not.toHaveBeenCalled();
        h.placement = { ...h.placement, lifecycleJobId: null };
        await blocked('update_unsupported');
        expect(h.plan).not.toHaveBeenCalled();
    });

    it('an unreadable deployment proves nothing: update_status_unknown (read-only re-check), never available', async () => {
        h.deployments = { ok: false, invalid: ['EZIL_AWS_LIFECYCLE_DEPLOYMENTS'] };
        await blocked('update_status_unknown');
    });

    it.each(['source_digest_unknown', 'unsupported_predecessor', 'release_mismatch'])('a %s release: update_unsupported', async code => {
        h.release.mockImplementation((kind: string) => {
            if (kind === 'candidates' && code !== 'unsupported_predecessor') throw new Error(code);
            if (kind === 'resolve') throw new Error(code);
            return { sources: [{ amiId: 'ami-1' }] };
        });
        await blocked('update_unsupported');
    });

    it('a lower shared by several releases must resolve for every candidate (one unsupported: update_unsupported)', async () => {
        h.release.mockImplementation((kind: string, _entry: unknown, _lower: unknown, ami?: string) => {
            if (kind === 'candidates') return { sources: [{ amiId: 'ami-1' }, { amiId: 'ami-2' }] };
            if (ami === 'ami-2') throw new Error('unsupported_predecessor');
            return {};
        });
        await blocked('update_unsupported');
    });

    it('an ineligible plan (free, grant pending, other machine type): plan_not_eligible', async () => {
        h.plan.mockResolvedValue(false);
        await blocked('plan_not_eligible');
    });

    it('a RUNNING computer whose open epoch would pass the running-session shortcut, but whose NEXT start is out of allowance: never a Stop advised', async () => {
        h.placement = { ...h.placement, state: 'RUNNING' };
        // The billing gate as it behaves with this computer's epoch open: the default shortcut admits, freshStart decides.
        h.plan.mockImplementation(async (_c: string, _u: string, _t: string, options?: { freshStart?: true }) => !options?.freshStart);
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'unavailable', reason: 'plan_not_eligible' });
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'plan_not_eligible' });
        expect(h.plan.mock.calls.every(call => (call[3] as { freshStart?: true } | undefined)?.freshStart === true)).toBe(true);
        expect(h.advance).not.toHaveBeenCalled();
        expect(h.inspect).not.toHaveBeenCalled();
    });

    it('the same RUNNING computer with its next start allowed: available, restartRequired (and the POST still does nothing)', async () => {
        h.placement = { ...h.placement, state: 'RUNNING' };
        h.plan.mockImplementation(async (_c: string, _u: string, _t: string, options?: { freshStart?: true }) => options?.freshStart === true);
        const expected = { ...base, state: 'available', restartRequired: true, reason: 'stop_required' };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual(expected);
        expect(await ownerImageUpdate(db, C, U, true)).toEqual(expected);
        expect(h.advance).not.toHaveBeenCalled();
        expect(h.inspect).not.toHaveBeenCalled();
    });

    it('a RUNNING computer without the source identity prepare needs (null fsUuid): update_unsupported, and the POST stops and reserves nothing', async () => {
        h.placement = { ...h.placement, state: 'RUNNING', fsUuid: null };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'unavailable', reason: 'update_unsupported' });
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'update_unsupported' });
        expect(h.advance).not.toHaveBeenCalled();
        expect(h.inspect).not.toHaveBeenCalled();
    });

    it.each(['instanceId', 'volumeId', 'fsUuid', 'fenceToken', 'instanceType'])('a missing %s, STOPPED or RUNNING: update_unsupported', async field => {
        h.placement = { ...h.placement, [field]: null };
        await blocked('update_unsupported');
    });

    it('an allowance or billing read that fails: plan_not_eligible, never available', async () => {
        h.plan.mockRejectedValue(new Error('billing down'));
        await blocked('plan_not_eligible');
    });

    it('a lifecycle job on the placement: computer_busy', async () => {
        h.placement = { ...h.placement, lifecycleJobId: JOB };
        await blocked('computer_busy');
    });

    it('a switch or restart in flight, or an unreadable transition record: computer_busy', async () => {
        h.meta.mockResolvedValue({ transition: RUNNING_TRANSITION, opening: null });
        await blocked('computer_busy');
        h.meta.mockRejectedValue(new Error('down'));
        await blocked('computer_busy');
    });

    it.each(['STARTING', 'MOUNTING', 'DRAINING', 'STOPPING', 'UNCONFIRMED', 'RECOVERING'])('a %s placement is computer_busy, never stop_required', async state => {
        h.placement = { ...h.placement, state };
        expect(await ownerImageUpdate(db, C, U, false)).toEqual({ ...base, state: 'unavailable', reason: 'computer_busy' });
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'computer_busy' });
        expect(h.advance).not.toHaveBeenCalled();
    });

    it('an unrelated image job (operator, under recovery, another owner, unreadable) holding the computer: computer_busy', async () => {
        h.readError = new ImageJobConflictError();
        h.job = { jobId: JOB, ownerUserId: U, phase: 'snapshot_pending', failureCode: null, recoveryDocument: null };
        h.automatic = false;
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'computer_busy' });
        h.automatic = true;
        h.job = { ...h.job, recoveryDocument: '{}' };
        expect(await ownerImageUpdate(db, C, U, true)).toMatchObject({ state: 'unavailable', reason: 'computer_busy' });
        h.job = { ...h.job, recoveryDocument: null, ownerUserId: '44444444-4444-4444-8444-444444444444' };
        expect(await ownerImageUpdate(db, C, U, false)).toMatchObject({ state: 'unavailable', reason: 'computer_busy' });
        h.inspect.mockRejectedValueOnce(new ImageJobConflictError());
        expect(await ownerImageUpdate(db, C, U, true)).toMatchObject({ state: 'unavailable', reason: 'computer_busy' });
        expect(h.advance).not.toHaveBeenCalled();
    });

    it('another owner\'s placement is NOT_FOUND, with nothing read further or dispatched', async () => {
        h.readError = new PlacementOwnerError(C);
        await expect(ownerImageUpdate(db, C, U, true)).rejects.toMatchObject({ code: 'NOT_FOUND' } satisfies Partial<TRPCError>);
        expect(h.inspect).not.toHaveBeenCalled();
        expect(h.advance).not.toHaveBeenCalled();
    });
});

describe('request (POST): revalidated, then only the guarded engine, mapped onto the contract', () => {
    it('a RUNNING eligible computer: the pre-Stop authority check, with no side effect', async () => {
        h.placement = { ...h.placement, state: 'RUNNING' };
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'available', restartRequired: true, reason: 'stop_required' });
        expect(h.plan).toHaveBeenCalledTimes(1);
        expect(h.advance).not.toHaveBeenCalled();
        expect(h.inspect).not.toHaveBeenCalled();
    });

    it('a STOPPED computer re-runs the preflight, then starts the deterministic job (allowStart) and reports its milestone', async () => {
        h.advance.mockResolvedValue(reply(202, { jobId: JOB, phase: 'snapshot_pending', eligible: true }));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'updating', percent: 20, stage: 'saving_files' });
        expect(h.plan).toHaveBeenCalledTimes(1);
        expect(h.advance).toHaveBeenCalledExactlyOnceWith(db, C, U, true, undefined, false);
        expect(h.plan.mock.invocationCallOrder[0]!).toBeLessThan(h.advance.mock.invocationCallOrder[0]!);
    });

    it('a join (Settings\' update watch) advances the job holding the computer and never starts one', async () => {
        // No job holds the computer: a join is the status read, for a STOPPED and a RUNNING computer alike.
        expect(await ownerImageUpdate(db, C, U, 'join', true)).toEqual({ ...base, state: 'available' });
        h.placement = { ...h.placement, state: 'RUNNING' };
        expect(await ownerImageUpdate(db, C, U, 'join', true)).toEqual({ ...base, state: 'available', restartRequired: true, reason: 'stop_required' });
        expect(h.advance).not.toHaveBeenCalled();
        // A job holds it: the join advances that job only (allowStart false), as the first-party owner.
        h.readError = new ImageJobConflictError();
        h.job = { jobId: JOB, ownerUserId: U, phase: 'snapshot_pending', failureCode: null, recoveryDocument: null };
        h.advance.mockResolvedValue(reply(202, { jobId: JOB, phase: 'launch_pending', eligible: true }));
        expect(await ownerImageUpdate(db, C, U, 'join', true)).toMatchObject({ state: 'updating', percent: 40 });
        expect(h.advance).toHaveBeenCalledExactlyOnceWith(db, C, U, false, { expectedJobId: JOB }, true);
    });

    it('a first-party request asks the rollout (and the engine) on the owner\'s behalf; any other request never does', async () => {
        h.advance.mockResolvedValue(reply(202, { jobId: JOB, phase: 'snapshot_pending', eligible: true }));
        await ownerImageUpdate(db, C, U, true, true);
        expect(h.rolloutArgs.at(-1)).toEqual([C, U]);
        expect(h.advance).toHaveBeenLastCalledWith(db, C, U, true, undefined, true);
        await ownerImageUpdate(db, C, U, true);
        expect(h.rolloutArgs.at(-1)).toEqual([C, undefined]);
        expect(h.advance).toHaveBeenLastCalledWith(db, C, U, true, undefined, false);
    });

    it('a job already in flight is joined (allowStart false), twice without a second start', async () => {
        h.readError = new ImageJobConflictError();
        h.job = { jobId: JOB, ownerUserId: U, phase: 'verifying', failureCode: null, recoveryDocument: null };
        h.advance.mockResolvedValue(reply(202, { jobId: JOB, phase: 'verifying', eligible: true }));
        const first = await ownerImageUpdate(db, C, U, true);
        const second = await ownerImageUpdate(db, C, U, true);
        expect(first).toEqual({ ...base, state: 'updating', percent: 60, stage: 'checking_computer' });
        expect(second).toEqual(first);
        expect(h.advance.mock.calls).toEqual([[db, C, U, false, { expectedJobId: JOB }, false], [db, C, U, false, { expectedJobId: JOB }, false]]);
    });

    it('a join whose bound job was replaced in between advances nothing and reports the job store read only', async () => {
        h.readError = new ImageJobConflictError();
        h.job = { jobId: JOB, ownerUserId: U, phase: 'snapshot_pending', failureCode: null, recoveryDocument: null };
        // The engine refused the stale binding (a different job now holds the computer): never a failure card.
        h.advance.mockImplementation(async () => {
            h.job = { jobId: '44444444-4444-4444-8444-444444444444', ownerUserId: U, phase: 'fencing', failureCode: null, recoveryDocument: null };
            return reply(409, { failureCode: 'source_identity_mismatch' });
        });
        expect(await ownerImageUpdate(db, C, U, 'join', true)).toMatchObject({ state: 'updating', percent: 20 });
        expect(h.advance).toHaveBeenCalledExactlyOnceWith(db, C, U, false, { expectedJobId: JOB }, true);
        // And if nothing holds the computer any more, the join is not a failure either.
        h.advance.mockReset().mockImplementation(async () => { h.job = null; return reply(409, { failureCode: 'source_identity_mismatch' }); });
        h.job = { jobId: JOB, ownerUserId: U, phase: 'snapshot_pending', failureCode: null, recoveryDocument: null };
        expect(await ownerImageUpdate(db, C, U, 'join', true)).toEqual({ ...base, state: 'unavailable', reason: 'computer_busy' });
    });

    it('a succeeded, eligible job is up_to_date (not the 80% Code-open milestone)', async () => {
        h.advance.mockResolvedValue(reply(200, { jobId: JOB, phase: 'succeeded', eligible: true }));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'up_to_date' });
    });

    it.each([['failed', 'launch_failed', 'launch_failed'], ['cancelled', 'preparation_failed', 'preparation_failed'], ['recovered', null, 'computer_update_failed']])(
        'a %s job is failed with the engine code', async (phase, failureCode, reason) => {
            h.advance.mockResolvedValue(reply(200, { jobId: JOB, phase, failureCode }));
            expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'failed', reason });
        });

    it('the engine\'s plan check refusing before any job (bare 409) is plan_not_eligible', async () => {
        h.advance.mockResolvedValue(reply(409, {}));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'plan_not_eligible' });
    });

    it('operator_required is unavailable with that reason', async () => {
        h.advance.mockResolvedValue(reply(403, { failureCode: 'operator_required' }));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'operator_required' });
    });

    it('image_job_conflict: updating when this owner\'s automatic job holds it, else computer_busy', async () => {
        h.advance.mockResolvedValue(reply(409, { failureCode: 'image_job_conflict' }));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'computer_busy' });
        h.job = { jobId: JOB, ownerUserId: U, phase: 'snapshot_ready', failureCode: null, recoveryDocument: null };
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'updating', percent: 40, stage: 'starting_computer' });
    });

    it('a release refusal surfacing only at prepare is update_unsupported; another pre-job code is failed with it', async () => {
        h.advance.mockResolvedValue(reply(409, { failureCode: 'unsupported_predecessor' }));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'update_unsupported' });
        h.advance.mockResolvedValue(reply(409, { failureCode: 'source_identity_mismatch' }));
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'failed', reason: 'source_identity_mismatch' });
    });

    it('no engine answer (gates closed meanwhile, collaborators missing) is not offered', async () => {
        expect(await ownerImageUpdate(db, C, U, true)).toEqual({ ...base, state: 'unavailable', reason: 'update_not_offered' });
    });
});
