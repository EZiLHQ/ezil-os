/**
 * `/api/shell/computer-update` through the real route and the real `ownerImageUpdate`; the session, `computer.get`,
 * placement reads and the automatic engine are mocked at their seams.
 */
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const userId = '11111111-1111-4111-8111-111111111111';
const computerId = '22222222-2222-4222-8222-222222222222';
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;
const state = vi.hoisted(() => ({
    signedIn: true, owned: true, gets: [] as unknown[], placementState: 'STOPPED', planAllows: true, delegated: false,
    advance: vi.fn(), rollout: vi.fn(),
}));

vi.mock('@/server/api/trpc', () => ({
    createTRPCContext: async () => ({ user: state.signedIn ? { id: userId } : null, db: {},
        ...(state.delegated ? { delegation: { status: 'accepted' } } : {}) }),
}));
vi.mock('@/server/api/root', () => ({ appRouter: { createCaller: () => ({ computer: {
    get: async (input: { id: string }) => {
        state.gets.push(input);
        if (!state.owned) throw new TRPCError({ code: 'NOT_FOUND', message: 'Computer not found' });
        return { id: input.id };
    },
} }) } }));
vi.mock('@/server/lib/compute/placement', async original => ({
    ...await original<Record<string, unknown>>(),
    readPlacementProvider: async () => 'aws-ec2',
    readPlacement: async () => ({ provider: 'aws-ec2', store: 'ebs', record: {
        computerId, ownerUserId: userId, provider: 'aws-ec2', state: state.placementState, region: 'ap-south-1', lifecycleJobId: null,
        instanceId: 'i-0123456789abcdef0', volumeId: 'vol-0123456789abcdef0', fsUuid: '44444444-4444-4444-8444-444444444444',
        fenceToken: '55555555-5555-4555-8555-555555555555', instanceType: 'm6i.large' } }),
    readRecordedLowerDigest: async () => OLD,
}));
vi.mock('@/server/lib/compute/aws-intent', async original => ({
    ...await original<Record<string, unknown>>(),
    readLifecycleDeployments: () => ({ ok: true, deployments: { 'ap-south-1': { region: 'ap-south-1', lowerImageDigest: NEW } } }),
}));
vi.mock('@/server/lib/compute/aws-rebase-release', async original => ({
    ...await original<Record<string, unknown>>(),
    rebaseReleaseCandidates: () => ({ sources: [{ amiId: 'ami-1' }] }),
    resolveRebaseReleases: () => ({}),
}));
vi.mock('@/server/lib/compute/progress', async original => ({
    ...await original<Record<string, unknown>>(),
    readComputerMeta: async () => ({ transition: null, opening: null }),
}));
vi.mock('@/server/lib/compute/aws-auto-update', () => ({
    advanceStagingImageJob: state.advance, automaticImageUpdateOffered: () => true, automaticImageUpdateRollout: state.rollout,
    automaticImageUpdatePlanAllows: async () => state.planAllows,
}));

import { GET, POST } from './route';

const get = (id = computerId) => GET(new Request(`https://os.example/api/shell/computer-update?${new URLSearchParams({ computerId: id })}`));
const post = (body: unknown, headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }) => POST(new Request('https://os.example/api/shell/computer-update', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
const status = { ok: true, computerId, provider: 'aws-ec2', restartRequired: false, reason: null, percent: null, stage: null };

beforeEach(() => {
    vi.stubEnv('EZIL_AWS_COMPUTERS_ENABLED', '1');
    state.signedIn = true; state.owned = true; state.gets = []; state.placementState = 'STOPPED'; state.planAllows = true; state.delegated = false;
    state.rollout.mockReset().mockReturnValue('offered');
    state.advance.mockReset().mockResolvedValue({ status: 202, body: { schemaVersion: 1, computerId, jobId: '33333333-3333-4333-8333-333333333333',
        phase: 'reserved', eligible: true, failureCode: null } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('/api/shell/computer-update', () => {
    it('GET reports the status and never starts anything', async () => {
        const res = await get();
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toContain('no-store');
        expect(await res.json()).toEqual({ ...status, state: 'available' });
        expect(state.gets).toEqual([{ id: computerId }]);
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('POST on a STOPPED computer starts the guarded update and answers updating', async () => {
        expect(await (await post({ computerId })).json()).toEqual({ ...status, state: 'updating', percent: 20, stage: 'saving_files' });
        expect(state.advance).toHaveBeenCalledExactlyOnceWith({}, computerId, userId, true, undefined, false);
    });

    it('a join POST (the update watch) never starts an update on an idle computer: it answers as the status read', async () => {
        expect(await (await post({ computerId, join: true })).json()).toEqual({ ...status, state: 'available' });
        expect(state.advance).not.toHaveBeenCalled();
        // Only an exact `true` is a join: anything else is the ordinary start POST.
        await post({ computerId, join: 'true' });
        expect(state.advance).toHaveBeenCalledExactlyOnceWith({}, computerId, userId, true, undefined, false);
    });

    it('only the owner\'s own first-party staging Settings ask is first-party (the one a staging owner update permit can lift the pause for)', async () => {
        const staging = { 'sec-fetch-site': 'same-origin', origin: 'https://os-staging.ezil.work' };
        await post({ computerId }, staging);
        expect(state.rollout).toHaveBeenLastCalledWith(computerId, userId);
        expect(state.advance).toHaveBeenLastCalledWith({}, computerId, userId, true, undefined, true);
        // A bearer token, a delegated session, or a write without the staging OS origin is never first-party.
        for (const [headers, delegated] of [[{ ...staging, authorization: 'Bearer x' }, false], [staging, true],
            [{ 'sec-fetch-site': 'same-origin' }, false]] as const) {
            state.delegated = delegated;
            await post({ computerId }, headers);
            expect(state.rollout).toHaveBeenLastCalledWith(computerId, undefined);
            expect(state.advance).toHaveBeenLastCalledWith({}, computerId, userId, true, undefined, false);
        }
        state.delegated = false;
        // A same-origin status read is first-party (it never dispatches); a read without sec-fetch-site is not.
        await GET(new Request(`https://os-staging.ezil.work/api/shell/computer-update?computerId=${computerId}`, { headers: { 'sec-fetch-site': 'same-origin' } }));
        expect(state.rollout).toHaveBeenLastCalledWith(computerId, userId);
        await get();
        expect(state.rollout).toHaveBeenLastCalledWith(computerId, undefined);
    });

    it('POST on a RUNNING computer is the pre-Stop check: it does nothing and answers stop_required only when eligible', async () => {
        state.placementState = 'RUNNING';
        expect(await (await post({ computerId })).json()).toEqual({ ...status, state: 'available', restartRequired: true, reason: 'stop_required' });
        state.planAllows = false;
        expect(await (await post({ computerId })).json()).toEqual({ ...status, state: 'unavailable', reason: 'plan_not_eligible' });
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('an ineligible plan is never available and never dispatches, for GET or POST', async () => {
        state.planAllows = false;
        expect(await (await get()).json()).toEqual({ ...status, state: 'unavailable', reason: 'plan_not_eligible' });
        expect(await (await post({ computerId })).json()).toEqual({ ...status, state: 'unavailable', reason: 'plan_not_eligible' });
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('unauthenticated GET and POST are the shell 401, before ownership or the body is read', async () => {
        state.signedIn = false;
        for (const res of [await get(), await post('{not json')]) {
            expect(res.status).toBe(401);
            expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED', reason: 'session_missing' } });
        }
        expect(state.gets).toEqual([]);
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('a cross-origin POST is refused before the session, ownership or engine', async () => {
        const refused: Record<string, string>[] = [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil-app.example' }];
        for (const headers of refused) {
            const res = await post({ computerId }, headers);
            expect(res.status).toBe(403);
            expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(state.gets).toEqual([]);
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('another owner\'s computer is NOT_FOUND for GET and POST, with no placement read or engine call', async () => {
        state.owned = false;
        expect((await get()).status).toBe(404);
        expect((await post({ computerId })).status).toBe(404);
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('a malformed body is a 400; a non-string computer id is refused by computer.get', async () => {
        expect((await post('{not json')).status).toBe(400);
        await post({ computerId: 7 });
        expect(state.gets).toEqual([{ id: '' }]);
    });
});
