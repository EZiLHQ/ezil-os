import { describe, expect, it, vi } from 'vitest';
import { fixtureRebaseDeployments, fixtureRebaseRelease } from './aws-intent.test-support';
import { LifecycleDeploymentSchema, type LifecycleDeployment } from './aws-intent';
import { handleImageRebase, type ImageRebaseRequest } from './aws-rebase-orchestrator';
import { rebaseManifestSha256, rebaseReleaseCandidates, sourceDeploymentFor, type RetainedRebaseManifestPins } from './aws-rebase-release';
import { createImageJobStore } from './aws-rebase-store';
import { isRetainedRebaseJob, retainedRebaseJobId } from './aws-retained-rebase';
import { rebaseSetup, releasedPoolSetup } from './aws-rebase.test-support';

/**
 * Staging case: a STOPPED computer on lower 1.0.63 reaches active 1.0.72 through the exact registry lineage
 * .63 -> .66 -> .70 -> .71 -> .72, one signed retained hop per approval. The fixture's `a` lower is .63 and its `b` lower is .66.
 */
type Version = '63' | '66' | '70' | '71' | '72';
interface Hop { from: Version; retained: Version; bridges: readonly Version[] }
const H1: Hop = { from: '63', retained: '66', bridges: ['70', '71'] };
const H2: Hop = { from: '66', retained: '70', bridges: ['71'] };
const H3: Hop = { from: '70', retained: '71', bridges: [] };
const H4: Hop = { from: '71', retained: '72', bridges: [] };
const HOPS = [['H1 .63->.66', H1], ['H2 .66->.70', H2], ['H3 .70->.71', H3], ['H4 .71->.72 (final hop)', H4]] as const;
const STAGING = 'https://os-staging.ezil.work/api/compute/aws/enroll';

function successor(deployment: LifecycleDeployment, hex: string, n: number): LifecycleDeployment {
    const version = (arn: string) => arn.replace(/:[0-9]+$/, ':' + n);
    return { ...deployment, amiId: 'ami-' + hex.repeat(17), previousLowerImageDigest: deployment.lowerImageDigest,
        lowerImageDigest: 'sha256:' + hex.repeat(64), launchTemplateVersion: String(n),
        stateMachineVersionArn: version(deployment.stateMachineVersionArn),
        preparationStateMachineVersionArn: version(deployment.preparationStateMachineVersionArn!),
        recoveryStateMachineVersionArn: version(deployment.recoveryStateMachineVersionArn!) };
}

function manifest(d: LifecycleDeployment) {
    const repository = `${d.accountId}.dkr.ecr.${d.region}.amazonaws.com/desktop`;
    return { ...fixtureRebaseRelease(d), lowerImageRef: `${repository}@${d.lowerImageDigest}`,
        previousLowerImageRef: d.previousLowerImageDigest === null ? null : `${repository}@${d.previousLowerImageDigest}` };
}
type Manifest = ReturnType<typeof manifest>;

/** The five-record registry, in creation order, built from the .63 and .66 deployments. */
function lineage(d63: LifecycleDeployment, d66: LifecycleDeployment) {
    const d70 = successor(d66, 'c', 70), d71 = successor(d70, 'd', 71), d72 = successor(d71, 'e', 72);
    const d: Record<Version, LifecycleDeployment> = { 63: d63, 66: d66, 70: d70, 71: d71, 72: d72 };
    const m = Object.fromEntries(Object.entries(d).map(([v, x]) => [v, manifest(x)])) as Record<Version, Manifest>;
    const releases: Manifest[] = (['63', '66', '70', '71', '72'] as const).map(v => m[v]);
    const sha = (v: Version) => rebaseManifestSha256(m[v]);
    const lower = (v: Version) => d[v].lowerImageDigest!;
    return { d, m, releases, sha, lower, entry: () => ({ ...d72, releases }) };
}

function pinsFor(l: ReturnType<typeof lineage>, hop: Pick<Hop, 'retained' | 'bridges'>): RetainedRebaseManifestPins {
    const [first, second] = hop.bridges;
    return { activeManifestSha256: l.sha('72'), retainedManifestSha256: l.sha(hop.retained),
        ...(first ? { interveningManifestSha256: l.sha(first) } : {}), ...(second ? { secondInterveningManifestSha256: l.sha(second) } : {}) };
}

describe('retained rebase chain: rebaseReleaseCandidates over the .63..72 registry', () => {
    const fixture = fixtureRebaseDeployments();
    const pure = () => lineage(fixture.sourceDeployment, fixture.deployment);

    it('models the lineage exactly: each record links to its predecessor and .72 is the active target', () => {
        const l = pure();
        expect(l.d['63'].lowerImageDigest).toBe('sha256:' + 'a'.repeat(64));
        expect(l.d['66'].lowerImageDigest).toBe('sha256:' + 'b'.repeat(64));
        for (const [i, v] of (['66', '70', '71', '72'] as const).entries()) {
            const previous = l.releases[i]!;
            expect(l.m[v].previousLowerImageDigest).toBe(previous.lowerImageDigest);
            expect(l.m[v].previousLowerImageRef).toBe(previous.lowerImageRef);
        }
        expect(rebaseReleaseCandidates(l.entry(), l.lower('71')).target).toEqual(l.m['72']);
    });

    it.each(HOPS)('%s targets that hop\'s retained manifest with the active deployment re-pointed at it', (_name, hop) => {
        const l = pure();
        const result = rebaseReleaseCandidates(l.entry(), l.lower(hop.from), pinsFor(l, hop));
        expect(result.target).toEqual(l.m[hop.retained]);
        expect(rebaseManifestSha256(result.target)).toBe(l.sha(hop.retained));
        expect(result.deployment).toEqual(LifecycleDeploymentSchema.parse(sourceDeploymentFor(l.d['72'], l.m[hop.retained])));
        expect(result.deployment).toEqual(l.d[hop.retained]);
        expect(result.sources).toEqual([l.m[hop.from]]);
        if (hop === H4) expect(result.deployment).toEqual(l.d['72']);
    });

    const refusals: [string, Version, (l: ReturnType<typeof lineage>) => RetainedRebaseManifestPins, string][] = [
        ['second intermediate without the first', '63', l => ({ ...pinsFor(l, H1), interveningManifestSha256: undefined }), 'release_mismatch'],
        ['intermediates in the wrong order', '63', l => pinsFor(l, { retained: '66', bridges: ['71', '70'] }), 'unsupported_predecessor'],
        ['H1 with only the first intermediate', '63', l => pinsFor(l, { retained: '66', bridges: ['70'] }), 'unsupported_predecessor'],
        ['H1 with only the second intermediate', '63', l => pinsFor(l, { retained: '66', bridges: ['71'] }), 'unsupported_predecessor'],
        ['H1 with no intermediate', '63', l => pinsFor(l, { retained: '66', bridges: [] }), 'unsupported_predecessor'],
        ['the same intermediate twice', '63', l => pinsFor(l, { retained: '66', bridges: ['70', '70'] }), 'release_mismatch'],
        ['the active release as an intermediate', '70', l => pinsFor(l, { retained: '71', bridges: ['72'] }), 'release_mismatch'],
        ['final hop with one intervening', '71', l => pinsFor(l, { retained: '72', bridges: ['71'] }), 'release_mismatch'],
        ['final hop with two intervening', '70', l => pinsFor(l, { retained: '72', bridges: ['70', '71'] }), 'release_mismatch'],
        ['final hop with only a second intervening', '71', l => ({ ...pinsFor(l, H4), secondInterveningManifestSha256: l.sha('71') }), 'release_mismatch'],
        ['final hop from an older lower', '70', l => pinsFor(l, H4), 'unsupported_predecessor'],
        ['already current: lower .72 with the final-hop pin', '72', l => pinsFor(l, H4), 'unsupported_predecessor'],
        ['stale H3 pins presented at lower .63', '63', l => pinsFor(l, H3), 'unsupported_predecessor'],
        ['stale H1 pins presented at lower .66', '66', l => pinsFor(l, H1), 'unsupported_predecessor'],
        ['an active pin that is not the active release', '63', l => ({ ...pinsFor(l, H1), activeManifestSha256: l.sha('71') }), 'release_mismatch'],
    ];
    it.each(refusals)('refuses %s', (_name, lower, pins, code) => {
        const l = pure();
        expect(() => rebaseReleaseCandidates(l.entry(), l.lower(lower), pins(l))).toThrow(new RegExp(`^${code}$`));
    });

    it('refuses a broken link: an intermediate whose previous lower is not its predecessor', () => {
        const l = pure();
        // Internally consistent (ref and digest agree), so only the link check can refuse it.
        Object.assign(l.m['70'], { previousLowerImageDigest: l.m['63'].lowerImageDigest, previousLowerImageRef: l.m['63'].lowerImageRef });
        expect(() => rebaseReleaseCandidates(l.entry(), l.lower('63'), pinsFor(l, H1))).toThrow(/^unsupported_predecessor$/);
        // A ref that disagrees with its own digest is refused as a malformed record.
        Object.assign(l.m['70'], { previousLowerImageDigest: l.m['66'].lowerImageDigest, previousLowerImageRef: l.m['72'].lowerImageRef });
        expect(() => rebaseReleaseCandidates(l.entry(), l.lower('63'), pinsFor(l, H1))).toThrow(/^release_mismatch$/);
    });

    it('refuses a duplicate pinned manifest and a pinned manifest absent from the registry', () => {
        const duplicated = pure();
        duplicated.releases.splice(3, 0, { ...duplicated.m['71'] });
        expect(() => rebaseReleaseCandidates(duplicated.entry(), duplicated.lower('63'), pinsFor(duplicated, H1))).toThrow(/^release_mismatch$/);
        const absent = pure();
        const pins = pinsFor(absent, H1);
        absent.releases.splice(2, 1);
        expect(() => rebaseReleaseCandidates(absent.entry(), absent.lower('63'), pins)).toThrow(/^release_mismatch$/);
    });
});

interface Approval {
    [member: string]: unknown;
    retainedManifestSha256: string;
    sourceLowerDigest: string;
    interveningManifestSha256?: string;
    secondInterveningManifestSha256?: string;
}

function setup(hop: Hop) {
    const s = releasedPoolSetup();
    const env = s.deps.env;
    const l = lineage(s.provisioned, s.source.deployment);
    const from = l.d[hop.from];
    let releaseArn = s.releaseArn;
    if (hop.from !== '63') {
        s.setProvision(from);
        releaseArn = s.setRelease({ deployment: from });
        s.fake.placements[0]!.lower_image_digest = from.lowerImageDigest;
    }
    const pins = pinsFor(l, hop);
    const approval: Approval = { schemaVersion: 1, computerId: s.source.computerId, ownerUserId: s.owner,
        sourceGeneration: s.source.sourceGeneration, sourceLeaseEpoch: s.source.sourceLeaseEpoch,
        sourceFenceToken: s.source.sourceFenceToken, sourceLowerDigest: from.lowerImageDigest!, ...pins };
    const record = { ...l.d['72'], releases: l.releases };
    const apply = () => {
        env.EZIL_AWS_RETAINED_REBASE_APPROVAL = JSON.stringify(approval);
        env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS = JSON.stringify({ [record.region]: record });
    };
    env.EZIL_AWS_ENROLL_URL = STAGING;
    s.deps.allowRetainedTarget = true;
    apply();
    const pin = pins.retainedManifestSha256;
    const request = (operation: 'plan' | 'prepare', overrides: Partial<ImageRebaseRequest> = {}) => ({
        schemaVersion: 1, operation, computerId: s.source.computerId, jobId: null,
        retainedTargetManifestSha256: pin, sourceRetirementExecutionArn: releaseArn, ...overrides,
    });
    const signed = (operation: 'plan' | 'prepare', overrides: Partial<ImageRebaseRequest> = {}) => handleImageRebase(s.deps, request(operation, overrides));
    /** Both plan and prepare refuse with exactly `code`, and nothing is reserved or started. */
    const refuses = async (code: string, overrides: Partial<ImageRebaseRequest> = {}) => {
        apply();
        expect((await signed('plan', overrides)).body).toEqual(expect.objectContaining({ eligible: false, jobId: null, phase: null, failureCode: code }));
        const prepared = await signed('prepare', overrides);
        expect(prepared.status).toBe(409);
        expect(prepared.body).toEqual(expect.objectContaining({ eligible: false, jobId: null, phase: null, failureCode: code }));
        expect(s.fake.imageJobs).toHaveLength(0);
        expect(s.fake.placements[0]!.image_upgrade_job_id).toBeNull();
        expect(s.started).toHaveLength(0);
    };
    return { ...s, l, env, approval, apply, record, pin, releaseArn, request, signed, refuses };
}

describe('retained rebase chain: signed operator hops through the orchestrator', () => {
    it.each(HOPS)('%s plans, prepares and launches exactly its retained target', async (_name, hop) => {
        const s = setup(hop);
        const originalRegistry = s.env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS;
        const retained = s.l.d[hop.retained];
        expect((await s.signed('plan')).body).toMatchObject({ eligible: true, jobId: null, failureCode: null });
        expect(s.started).toHaveLength(0);
        expect(s.fake.imageJobs).toHaveLength(0);

        const first = await s.signed('prepare');
        expect(first.body).toMatchObject({ eligible: true, phase: 'fencing', failureCode: null });
        const job = await s.current();
        const expectedId = retainedRebaseJobId({ computerId: s.source.computerId, sourceGeneration: s.source.sourceGeneration,
            sourceLeaseEpoch: s.source.sourceLeaseEpoch, sourceFenceToken: s.source.sourceFenceToken }, s.pin);
        expect(first.body.jobId).toBe(expectedId);
        expect(job.jobId).toBe(expectedId);
        expect(isRetainedRebaseJob(job)).toBe(true);
        expect(job.targetRelease).toEqual(s.l.m[hop.retained]);
        expect(job.sourceRelease).toEqual(s.l.m[hop.from]);
        expect(job.fromDigest).toBe(s.l.d[hop.from].lowerImageDigest);
        expect(job.toDigest).toBe(retained.lowerImageDigest);
        expect(JSON.parse(job.preparationDocument)).toMatchObject({ deployment: retained, releasedPoolHost: { releaseExecutionArn: s.releaseArn } });
        if (hop === H4) {
            // Final hop: the retained target IS the active release; the preparation runs on the active deployment itself.
            expect(job.targetRelease).toEqual(s.l.m['72']);
            expect(rebaseManifestSha256(job.targetRelease)).toBe(s.approval.activeManifestSha256);
            expect(JSON.parse(job.preparationDocument).deployment).toEqual(s.l.d['72']);
        }
        expect((await s.signed('prepare')).body.jobId).toBe(expectedId);
        expect(s.started).toHaveLength(1);

        await s.completePreparation();
        expect((await s.signed('prepare', { jobId: expectedId })).body.phase).toBe('snapshot_ready');
        delete s.env.EZIL_AWS_RETAINED_REBASE_APPROVAL;
        expect((await s.run('launch', expectedId)).body).toMatchObject({ eligible: true, jobId: expectedId, phase: 'launch_pending' });
        expect(s.started.map(x => x.stateMachineArn)).toEqual([retained.preparationStateMachineVersionArn, retained.stateMachineVersionArn]);
        expect(JSON.parse((await s.current()).launchDocument!).deployment).toEqual(retained);
        expect(s.env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS).toBe(originalRegistry);
        expect(s.fake.imageJobs).toHaveLength(1);
    });

    describe('invalid lineage refuses before any reservation', () => {
        it('second intermediate without the first: the approval schema refuses', async () => {
            const s = setup(H1);
            delete s.approval.interveningManifestSha256;
            await s.refuses('operator_required');
        });

        it('intermediates in the wrong order', async () => {
            const s = setup(H1);
            Object.assign(s.approval, { interveningManifestSha256: s.l.sha('71'), secondInterveningManifestSha256: s.l.sha('70') });
            await s.refuses('unsupported_predecessor');
        });

        it('a broken link: the first intermediate does not name the retained release as its predecessor', async () => {
            const s = setup(H1);
            Object.assign(s.l.m['70'], { previousLowerImageDigest: s.l.m['63'].lowerImageDigest, previousLowerImageRef: s.l.m['63'].lowerImageRef });
            s.approval.interveningManifestSha256 = s.l.sha('70');
            await s.refuses('unsupported_predecessor');
        });

        it('H1 with only one intermediate', async () => {
            const s = setup(H1);
            delete s.approval.secondInterveningManifestSha256;
            await s.refuses('unsupported_predecessor');
        });

        it.each(['70', '71'] as const)('final hop (retained == active) with intervening .%s', async bridge => {
            const s = setup(H4);
            s.approval.interveningManifestSha256 = s.l.sha(bridge);
            await s.refuses('release_mismatch');
        });

        it('final hop with two intervening', async () => {
            const s = setup(H4);
            Object.assign(s.approval, { interveningManifestSha256: s.l.sha('70'), secondInterveningManifestSha256: s.l.sha('71') });
            await s.refuses('release_mismatch');
        });

        it('a duplicate pinned manifest in the registry', async () => {
            const s = setup(H1);
            s.record.releases.splice(3, 0, { ...s.l.m['71'] });
            await s.refuses('release_mismatch');
        });

        it('a pinned intermediate absent from the registry', async () => {
            const s = setup(H1);
            s.record.releases.splice(2, 1);
            await s.refuses('release_mismatch');
        });

        it('an unknown approval member (strict schema)', async () => {
            const s = setup(H1);
            s.approval.thirdInterveningManifestSha256 = s.l.sha('72');
            await s.refuses('operator_required');
        });
    });

    describe('already current', () => {
        it('lower already .72 with the final-hop pin refuses', async () => {
            const s = setup({ from: '72', retained: '72', bridges: [] });
            await s.refuses('unsupported_predecessor');
            // The pinned chain refuses before the released-host proof is read.
            expect(s.deps.executions.history).not.toHaveBeenCalled();
        });

        it('lower already .72 on the ordinary (unpinned) operator path refuses as before', async () => {
            const s = setup({ from: '72', retained: '72', bridges: [] });
            delete s.env.EZIL_AWS_RETAINED_REBASE_APPROVAL;
            await s.refuses('unsupported_predecessor', { retainedTargetManifestSha256: undefined });
            // Unpinned: the registry alone accepts lower .72; the refusal comes after the released-host proof (resolveRebaseReleases).
            expect(s.deps.executions.history).toHaveBeenCalledWith('ap-south-1', s.releaseArn);
        });

        it('a listed, already-current source on the plain unpinned path refuses as before', async () => {
            const s = rebaseSetup();
            s.fake.placements[0]!.lower_image_digest = s.source.deployment.lowerImageDigest;
            expect((await s.run('plan')).body).toEqual(expect.objectContaining({ eligible: false, jobId: null, failureCode: 'unsupported_predecessor' }));
            expect((await s.run('prepare')).body).toEqual(expect.objectContaining({ eligible: false, jobId: null, failureCode: 'unsupported_predecessor' }));
            expect(s.fake.imageJobs).toHaveLength(0);
            expect(s.started).toHaveLength(0);
        });
    });

    describe('stale or mismatched approval', () => {
        it('an H3 approval presented while the placement lower is .63', async () => {
            const s = setup(H1);
            const h3 = pinsFor(s.l, H3);
            delete s.approval.interveningManifestSha256;
            delete s.approval.secondInterveningManifestSha256;
            Object.assign(s.approval, h3, { sourceLowerDigest: s.l.d['70'].lowerImageDigest });
            await s.refuses('operator_required', { retainedTargetManifestSha256: h3.retainedManifestSha256 });
        });

        it('an H3 approval relabelled with lower .63 still fails the lineage', async () => {
            const s = setup(H1);
            const h3 = pinsFor(s.l, H3);
            delete s.approval.interveningManifestSha256;
            delete s.approval.secondInterveningManifestSha256;
            Object.assign(s.approval, h3);
            await s.refuses('unsupported_predecessor', { retainedTargetManifestSha256: h3.retainedManifestSha256 });
        });

        it('an approval whose retained manifest differs from the request pin', async () => {
            const s = setup(H1);
            s.approval.retainedManifestSha256 = s.l.sha('70');
            await s.refuses('operator_required');
        });
    });

    it('the production enroll URL refuses even a valid H1 approval', async () => {
        const s = setup(H1);
        s.env.EZIL_AWS_ENROLL_URL = 'https://os.ezil.work/api/compute/aws/enroll';
        await s.refuses('operator_required');
    });
});

describe('retained rebase chain: each hop passes the staging pause only with its own owner, placement fence and live window', () => {
    /** The hop with the pause on and a 1 h window; the store's under-lock wall clock is the fixture's business clock. */
    async function pausedAtSnapshot(hop: Hop) {
        const s = setup(hop);
        s.env.EZIL_AWS_KILL_SWITCH = '1';
        s.approval.pausedLaunchExpiresAt = new Date(s.deps.now().getTime() + 3_600_000).toISOString();
        s.deps.store = createImageJobStore(s.fake.db, s.env, async () => false, () => s.deps.now());
        s.apply();
        const jobId = (await s.signed('prepare')).body.jobId!;
        await s.completePreparation();
        expect((await s.signed('prepare', { jobId })).body.phase).toBe('snapshot_ready');
        return { ...s, jobId };
    }
    const outcomes = (info: { mock: { calls: unknown[][] } }) => info.mock.calls.map(c => JSON.parse(String(c[0])))
        .filter(line => line.event === 'aws-retained-paused-launch').map(line => line.outcome);

    it.each(HOPS)('%s launches exactly its retained target under the pause', async (_name, hop) => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            const s = await pausedAtSnapshot(hop);
            const retained = s.l.d[hop.retained];
            expect((await s.run('launch', s.jobId)).body).toMatchObject({ eligible: true, jobId: s.jobId, phase: 'launch_pending' });
            expect(s.started.map(x => x.stateMachineArn)).toEqual([retained.preparationStateMachineVersionArn, retained.stateMachineVersionArn]);
            expect(JSON.parse((await s.current()).launchDocument!).deployment).toEqual(retained);
            expect(outcomes(info)).toEqual(['admitted']);
        } finally { info.mockRestore(); }
    });

    const drifts: [string, (s: Awaited<ReturnType<typeof pausedAtSnapshot>>) => void][] = [
        ['another owner', s => { s.approval.ownerUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; }],
        ['another source fence', s => { s.approval.sourceFenceToken = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; }],
        ['a window ending at the launch instant', s => { s.approval.pausedLaunchExpiresAt = s.deps.now().toISOString(); }],
    ];
    it.each(HOPS.flatMap(([name, hop]) => drifts.map(([drift, apply]) => [name, drift, hop, apply] as const)))(
        '%s with %s stays paused', async (_name, _drift, hop, drift) => {
            const info = vi.spyOn(console, 'info').mockImplementation(() => {});
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                const s = await pausedAtSnapshot(hop);
                drift(s);
                s.apply();
                expect((await s.run('launch', s.jobId)).body).toMatchObject({ eligible: false, failureCode: 'operator_required' });
                const job = await s.current();
                expect(job.phase).toBe('snapshot_ready');
                expect(job.launchDocument).toBeNull();
                expect(s.started.map(x => x.stateMachineArn)).toEqual([s.l.d[hop.retained].preparationStateMachineVersionArn]);
                expect(outcomes(info)).toEqual(['not_held']);
                expect(warn).toHaveBeenCalledWith('[image-rebase] AWS launch admission refused', { reason: 'kill_switch' });
            } finally { info.mockRestore(); warn.mockRestore(); }
        });
});
