import { describe, expect, it } from 'vitest';
import { readLifecycleDeployments } from './aws-intent';
import { attestationRegistry } from './aws-lower-attestation';
import { parseRebaseRelease, parseRebaseSourceRelease, PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY, REBASE_RELEASE_REGISTRY_CAPACITY, RebaseReleaseSchema,
    RebaseSourceReleaseSchema, rebaseRegistryCapacity, rebaseReleaseCandidates, resolveRebaseReleases, sourceDeploymentFor } from './aws-rebase-release';
import { fixtureReleaseRegistry32 as fixtureReleaseRegistry32Pilot, fixtureReleaseRegistry36 as fixtureReleaseRegistry36Pilot,
    fixtureReleaseRegistry37 as fixtureReleaseRegistry37Pilot, fixtureReleaseRegistry38 as fixtureReleaseRegistry38Pilot,
    fixtureReleaseRegistry39 as fixtureReleaseRegistry39Pilot, fixtureReleaseRegistry40 as fixtureReleaseRegistry40Pilot,
    fixtureReleaseRegistry41 as fixtureReleaseRegistry41Pilot, fixtureReleaseRegistry42 as fixtureReleaseRegistry42Pilot,
    fixtureReleaseRegistry43 as fixtureReleaseRegistry43Pilot, fixtureReleaseRegistry44 as fixtureReleaseRegistry44Pilot,
    fixtureReleaseRegistry45 as fixtureReleaseRegistry45Pilot, fixtureReleaseRegistry46 as fixtureReleaseRegistry46Pilot,
    fixtureReleaseRegistry47 as fixtureReleaseRegistry47Pilot, fixtureReleaseRegistry48 as fixtureReleaseRegistry48Pilot } from './aws-rebase-release-registry.test-support';
import { fixtureLiveWidthRegistry, fixtureRegistryCodecCompact1, fixtureReleaseRegistry106,fixtureReleaseRegistry16, fixtureReleaseRegistry26, fixtureReleaseRegistry32, fixtureReleaseRegistry36, fixtureReleaseRegistry37, fixtureReleaseRegistry38, fixtureReleaseRegistry39, fixtureReleaseRegistry40, fixtureReleaseRegistry41, fixtureReleaseRegistry42, fixtureReleaseRegistry43, fixtureReleaseRegistry44, fixtureReleaseRegistry45, fixtureReleaseRegistry46, fixtureReleaseRegistry47, fixtureReleaseRegistry48, fixtureReleaseRegistry52, fixtureSharedLowerSuccessor, LOWER_102, LOWER_105, PREMIUM_LOWER } from './aws-rebase-release-registry.test-support';

describe('staging-only 52-record capacity', () => {
    it('production (any namespace but mum) keeps the existing 48-record limit in all three readers; staging reads 52', () => {
        expect([rebaseRegistryCapacity('mum'), rebaseRegistryCapacity('prd'), rebaseRegistryCapacity(undefined)]).toEqual([52, 48, 48]);
        expect([REBASE_RELEASE_REGISTRY_CAPACITY, PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY]).toEqual([52, 48]);
        const production = (count: number) => (JSON.parse(fixtureLiveWidthRegistry(count).rendered
            .replaceAll('ezil-mum-', 'ezil-prd-').replaceAll('"namespace":"mum"', '"namespace":"prd"')) as Record<string, ReturnType<typeof fixtureLiveWidthRegistry>['entry']>)['ap-south-1'];
        for (const [count, readable] of [[48, true], [49, false]] as const) {
            const entry = production(count);
            const lower = entry.releases[0].lowerImageDigest;
            expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ 'ap-south-1': entry }) }, ['ap-south-1']).ok).toBe(readable);
            if (readable) {
                expect(() => rebaseReleaseCandidates(entry, lower)).not.toThrow();
                expect(attestationRegistry(entry).releases).toHaveLength(48);
            } else {
                expect(() => rebaseReleaseCandidates(entry, lower)).toThrow();
                expect(() => attestationRegistry(entry)).toThrow('release_mismatch');
            }
        }
        const staging = fixtureLiveWidthRegistry(49);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: staging.rendered }, [staging.region]).ok).toBe(true);
        expect(attestationRegistry(staging.entry).releases).toHaveLength(49);
    });
});

describe('B2/B4/B5 retained 1.0.6 release registry', () => {
    it('resolves 8dbc to 1.0.6 while preserving the entire legacy 1.0.2 source deployment', () => {
        const f = fixtureReleaseRegistry106();
        const resolved = resolveRebaseReleases(f.entry, LOWER_102);
        expect(resolved).toEqual({ source: f.release102, target: f.release106,
            deployment: f.deployment106, repository: f.repository });
        const source = sourceDeploymentFor(resolved.deployment, resolved.source);
        expect(source).toEqual(f.deployment102);
        expect(source).toMatchObject({ amiId: 'ami-22222222222222222', launchTemplateVersion: '3',
            lowerImageDigest: LOWER_102, previousLowerImageDigest: null,
            preparationStateMachineVersionArn: null, recoveryStateMachineVersionArn: null });
        expect(parseRebaseSourceRelease(f.release102, source, f.repository)).toEqual(f.release102);
        expect(parseRebaseRelease(JSON.stringify(f.release106), resolved.deployment, f.repository)).toEqual(f.release106);
    });

    it('refuses shared lower 34ac without observed AMI evidence', () => {
        const f = fixtureReleaseRegistry106();
        expect(f.release105.amiId).not.toBe(f.release106.amiId);
        expect(() => resolveRebaseReleases(f.entry, LOWER_105)).toThrow('release_mismatch');
    });

    it('accepts the rolled-back 1.0.5 tuple with 1.0.6 retained and resolves 8dbc to 1.0.5', () => {
        const f = fixtureReleaseRegistry106();
        const entry = { ...f.deployment105, releases: f.releases };
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [entry.region]: entry }) }, [entry.region]))
            .toEqual({ ok: true, deployments: { [entry.region]: f.deployment105 } });
        const resolved = resolveRebaseReleases(entry, LOWER_102);
        expect(resolved).toEqual({ source: f.release102, target: f.release105,
            deployment: f.deployment105, repository: f.repository });
        expect(parseRebaseRelease(f.release105, resolved.deployment, f.repository)).toEqual(f.release105);
        expect(sourceDeploymentFor(resolved.deployment, resolved.source)).toEqual(f.deployment102);
    });

    it.each([
        ['unregistered premium 0769', PREMIUM_LOWER, 'release_mismatch'],
        ['unknown source digest', null, 'source_digest_unknown'],
    ] as const)('refuses %s', (_label, lower, error) => {
        expect(() => resolveRebaseReleases(fixtureReleaseRegistry106().entry, lower)).toThrow(error);
    });

    it('refuses two records with the same full target tuple even if their provenance differs', () => {
        const f = fixtureReleaseRegistry106();
        const duplicate = { ...f.release106, agentCommit: 'f'.repeat(40) };
        expect(RebaseReleaseSchema.parse(duplicate)).toEqual(duplicate);
        expect(() => resolveRebaseReleases({ ...f.entry, releases: [...f.releases, duplicate] }, LOWER_102))
            .toThrow('release_mismatch');
    });

    it.each(['preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn'] as const)
    ('refuses a target with null %s, although it is valid source evidence', field => {
        const f = fixtureReleaseRegistry106();
        const target = { ...f.release106, [field]: null };
        expect(RebaseSourceReleaseSchema.parse(target)).toEqual(target);
        expect(RebaseReleaseSchema.safeParse(target).success).toBe(false);
        expect(() => parseRebaseRelease(target, f.deployment106, f.repository)).toThrow();
        expect(() => resolveRebaseReleases({ ...f.entry, releases: [f.release102, f.release105, target] }, LOWER_102))
            .toThrow('release_mismatch');
    });

    it('refuses a target with no predecessor even when its workflow pins match the region tuple', () => {
        const f = fixtureReleaseRegistry106();
        const target = { ...f.release106, previousLowerImageDigest: null, previousLowerImageRef: null };
        expect(RebaseReleaseSchema.parse(target)).toEqual(target);
        expect(() => resolveRebaseReleases({ ...f.entry, previousLowerImageDigest: null,
            releases: [f.release102, f.release105, target] }, LOWER_102)).toThrow('unsupported_predecessor');
    });

    it.each([{ order: [1, 0, 2] }, { order: [0, 2, 1] }])('refuses out-of-order createdAt at registry indexes $order', ({ order }) => {
        const f = fixtureReleaseRegistry106();
        expect(() => resolveRebaseReleases({ ...f.entry, releases: order.map(i => f.releases[i]!) }, LOWER_102))
            .toThrow('release_mismatch');
    });

    it.each([
        ['account', { accountId: '999999999999' }],
        ['region', { region: 'us-east-1' }],
        ['namespace', { namespace: 'foreign' }],
        ['repository', {}],
    ] as const)('refuses a schema-valid foreign %s source', (boundary, identity) => {
        const f = fixtureReleaseRegistry106();
        const source = { ...f.release102, ...identity };
        const repository = `${source.accountId}.dkr.ecr.${source.region}.amazonaws.com/${boundary === 'repository' ? 'foreign' : 'desktop'}`;
        source.lowerImageRef = `${repository}@${f.release102.lowerImageRef.split('@')[1]}`;
        source.stateMachineVersionArn = `arn:aws:states:${source.region}:${source.accountId}:stateMachine:ezil-${source.namespace}-lifecycle:8`;
        // Do not let malformed evidence mask the resolver's source/target boundary check.
        expect(RebaseSourceReleaseSchema.parse(source)).toEqual(source);
        expect(() => resolveRebaseReleases({ ...f.entry, releases: [source, f.release105, f.release106] }, LOWER_102))
            .toThrow('release_mismatch');
    });

    it('refuses a unique registered source that is not the target predecessor', () => {
        const f = fixtureReleaseRegistry106();
        const target = { ...f.release106, previousLowerImageDigest: PREMIUM_LOWER,
            previousLowerImageRef: `${f.repository}@${PREMIUM_LOWER}` };
        expect(RebaseReleaseSchema.parse(target)).toEqual(target);
        expect(() => resolveRebaseReleases({ ...f.entry, previousLowerImageDigest: PREMIUM_LOWER,
            releases: [f.release102, f.release105, target] }, LOWER_102)).toThrow('unsupported_predecessor');
    });

    it.each([
        ['amiId', 'ami-55555555555555555'],
        ['launchTemplateId', 'lt-22222222222222222'],
        ['launchTemplateVersion', '4'],
        ['stateMachineVersionArn', ':9'],
        ['preparationStateMachineVersionArn', ':1'],
        ['recoveryStateMachineVersionArn', ':1'],
    ] as const)('requires the target %s pin in both resolution and parsing', (field, value) => {
        const f = fixtureReleaseRegistry106();
        const deployment = { ...f.deployment106, [field]: value.startsWith(':')
            ? f.release106[field].replace(/:[0-9]+$/, value) : value };
        expect(() => resolveRebaseReleases({ ...deployment, releases: f.releases }, LOWER_102)).toThrow('release_mismatch');
        expect(() => parseRebaseRelease(f.release106, deployment, f.repository)).toThrow('release_mismatch');
    });

    it('requires the approved repository when parsing the selected 1.0.6 release', () => {
        const f = fixtureReleaseRegistry106();
        expect(() => parseRebaseRelease(f.release106, f.deployment106, f.repository + '-foreign')).toThrow('release_mismatch');
    });
});

describe('B2 shared lower resolved by observed AMI', () => {
    it.each(['release105', 'release106'] as const)('selects exactly %s for an eligible successor', key => {
        const f = fixtureSharedLowerSuccessor();
        expect(resolveRebaseReleases(f.entry, LOWER_105, f[key].amiId)).toEqual({
            source: f[key], target: f.target, deployment: f.deployment, repository: f.repository });
    });
    it.each(['release105', 'release106'] as const)('still refuses %s on 34ac for target 1.0.6 (previous 8dbc)', key => {
        const f = fixtureReleaseRegistry106();
        expect(() => resolveRebaseReleases(f.entry, LOWER_105, f[key].amiId)).toThrow('unsupported_predecessor');
    });
    it.each([undefined, '', 'ami-99999999999999999', 'ami-22222222222222222'])('refuses a missing, unknown or different-lower AMI %s', amiId => {
        expect(() => resolveRebaseReleases(fixtureSharedLowerSuccessor().entry, LOWER_105, amiId)).toThrow('release_mismatch');
    });
    it.each([{}, { agentCommit: 'f'.repeat(40) }])('refuses a duplicate selected (lower, AMI) pair %#', patch => {
        const f = fixtureSharedLowerSuccessor();
        f.entry.releases.splice(2, 0, { ...f.release105, ...patch });
        expect(() => resolveRebaseReleases(f.entry, LOWER_105, f.release105.amiId)).toThrow('release_mismatch');
    });
    it.each(['account', 'region', 'namespace', 'repository'] as const)('refuses a schema-valid shared-lower source in a foreign %s', boundary => {
        const f = fixtureSharedLowerSuccessor(), source = { ...f.release105 };
        if (boundary === 'account') source.accountId = '999999999999';
        if (boundary === 'region') source.region = 'us-east-1';
        if (boundary === 'namespace') source.namespace = 'foreign';
        const repository = `${source.accountId}.dkr.ecr.${source.region}.amazonaws.com/${boundary === 'repository' ? 'foreign' : 'desktop'}`;
        source.lowerImageRef = `${repository}@${LOWER_105}`;
        source.previousLowerImageRef = `${repository}@${LOWER_102}`;
        for (const [key, name] of [['stateMachineVersionArn', 'lifecycle'], ['preparationStateMachineVersionArn', 'rebase-preparation'],
            ['recoveryStateMachineVersionArn', 'recovery']] as const)
            source[key] = `arn:aws:states:${source.region}:${source.accountId}:stateMachine:ezil-${source.namespace}-${name}:1`;
        expect(RebaseSourceReleaseSchema.parse(source)).toEqual(source);
        f.entry.releases[1] = source;
        expect(() => resolveRebaseReleases(f.entry, LOWER_105, source.amiId)).toThrow('release_mismatch');
    });
    it('keeps unique 8dbc resolution independent of AMI evidence', () => {
        const f = fixtureReleaseRegistry106();
        expect(resolveRebaseReleases(f.entry, LOWER_102, 'ami-99999999999999999').source).toEqual(f.release102);
    });
});

describe('sixteen-record registry capacity and rollback compatibility', () => {
    it('accepts promotion through 1.0.22 and rollback with all sixteen immutable records', () => {
        const f = fixtureReleaseRegistry16();
        for (const [deployment, releases, target] of [
            [f.deployment116, f.retained.slice(0, 10), f.release116],
            [f.deployment117, f.retained.slice(0, 11), f.release117],
            [f.deployment116, f.retained.slice(0, 11), f.release116],
            [f.deployment118, f.retained.slice(0, 12), f.release118],
            [f.deployment119, f.retained.slice(0, 13), f.release119],
            [f.deployment120, f.retained.slice(0, 14), f.release120],
            [f.deployment121, f.retained.slice(0, 15), f.release121],
            [f.deployment122, f.retained, f.release122],
            [f.deployment121, f.retained, f.release121],
            [f.deployment120, f.retained, f.release120],
            [f.deployment119, f.retained, f.release119],
            [f.deployment118, f.retained, f.release118],
            [f.deployment117, f.retained, f.release117],
        ] as const) {
            const entry = { ...deployment, releases };
            const original = JSON.stringify(entry);
            expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [entry.region]: entry }) }, [entry.region]))
                .toEqual({ ok: true, deployments: { [entry.region]: deployment } });
            const resolved = resolveRebaseReleases(entry, LOWER_102);
            expect(resolved.target).toEqual(target);
            expect(sourceDeploymentFor(resolved.deployment, resolved.source)).toEqual(f.deployment102);
            expect(parseRebaseRelease(target, deployment, f.repository)).toEqual(target);
            expect(JSON.stringify(entry)).toBe(original);
        }
        expect(f.retained).toHaveLength(16);
        expect(f.retained.slice(0, 3)).toEqual(f.releases);
    });

    it('accepts twenty-five through fifty-two records including maintenance and refuses fifty-three in all three app readers even when all identities are valid', () => {
        // 52 is the staging (mum) limit: the synthetic pilot fixtures run as mum here, and stop at 48 under any other namespace.
        const staging = <T,>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll('ezil-pilot-', 'ezil-mum-').replaceAll('"namespace":"pilot"', '"namespace":"mum"'));
        const pilot = fixtureReleaseRegistry52();
        const pilot49 = { ...pilot.deployment118, releases: pilot.retained.slice(0, 49) };
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [pilot49.region]: pilot49 }) }, [pilot49.region]).ok).toBe(false);
        expect(() => attestationRegistry(pilot49)).toThrow('release_mismatch');
        const f = staging(pilot);
        const fixtureReleaseRegistry32 = () => staging(fixtureReleaseRegistry32Pilot()), fixtureReleaseRegistry36 = () => staging(fixtureReleaseRegistry36Pilot());
        const fixtureReleaseRegistry37 = () => staging(fixtureReleaseRegistry37Pilot()), fixtureReleaseRegistry38 = () => staging(fixtureReleaseRegistry38Pilot());
        const fixtureReleaseRegistry39 = () => staging(fixtureReleaseRegistry39Pilot()), fixtureReleaseRegistry40 = () => staging(fixtureReleaseRegistry40Pilot());
        const fixtureReleaseRegistry41 = () => staging(fixtureReleaseRegistry41Pilot()), fixtureReleaseRegistry42 = () => staging(fixtureReleaseRegistry42Pilot());
        const fixtureReleaseRegistry43 = () => staging(fixtureReleaseRegistry43Pilot()), fixtureReleaseRegistry44 = () => staging(fixtureReleaseRegistry44Pilot());
        const fixtureReleaseRegistry45 = () => staging(fixtureReleaseRegistry45Pilot()), fixtureReleaseRegistry46 = () => staging(fixtureReleaseRegistry46Pilot());
        const fixtureReleaseRegistry47 = () => staging(fixtureReleaseRegistry47Pilot()), fixtureReleaseRegistry48 = () => staging(fixtureReleaseRegistry48Pilot());
        expect(REBASE_RELEASE_REGISTRY_CAPACITY).toBe(52);
        expect(f.release125).toMatchObject({ previousLowerImageDigest: null, previousLowerImageRef: null });
        expect(RebaseSourceReleaseSchema.parse(f.release125)).toEqual(f.release125);
        const all = f.retained;
        expect(all).toHaveLength(52);
        for (let count = 25; count <= 52; count++) {
            const full = { ...f.deployment118, releases: all.slice(0, count) };
            expect(full.releases).toHaveLength(count);
            expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [full.region]: full }) }, [full.region]))
                .toEqual({ ok: true, deployments: { [full.region]: f.deployment118 } });
            expect(rebaseReleaseCandidates(full, LOWER_102).deployment).toEqual(f.deployment118);
            expect(() => resolveRebaseReleases(full, LOWER_102)).not.toThrow();
            expect(attestationRegistry(full).releases).toEqual(full.releases);
        }
        // The forty-eight-record registry stays the immutable prefix of the fifty-two.
        expect(JSON.stringify(all.slice(0, 48))).toBe(JSON.stringify(fixtureReleaseRegistry48().retained));
        // The thirty-two historical records and every later append stay byte-identical (immutable prefix, no history drop).
        expect(JSON.stringify(all.slice(0, 32))).toBe(JSON.stringify(fixtureReleaseRegistry32().retained));
        expect(all.slice(0, 35)).toEqual([...fixtureReleaseRegistry32().retained, f.release139, f.release140, f.release141]);
        expect(JSON.stringify(all.slice(0, 36))).toBe(JSON.stringify(fixtureReleaseRegistry36().retained));
        expect(JSON.stringify(all.slice(0, 37))).toBe(JSON.stringify(fixtureReleaseRegistry37().retained));
        expect(JSON.stringify(all.slice(0, 38))).toBe(JSON.stringify(fixtureReleaseRegistry38().retained));
        expect(JSON.stringify(all.slice(0, 39))).toBe(JSON.stringify(fixtureReleaseRegistry39().retained));
        expect(JSON.stringify(all.slice(0, 40))).toBe(JSON.stringify(fixtureReleaseRegistry40().retained));
        expect(JSON.stringify(all.slice(0, 41))).toBe(JSON.stringify(fixtureReleaseRegistry41().retained));
        expect(JSON.stringify(all.slice(0, 42))).toBe(JSON.stringify(fixtureReleaseRegistry42().retained));
        expect(JSON.stringify(all.slice(0, 43))).toBe(JSON.stringify(fixtureReleaseRegistry43().retained));
        expect(JSON.stringify(all.slice(0, 44))).toBe(JSON.stringify(fixtureReleaseRegistry44().retained));
        expect(JSON.stringify(all.slice(0, 45))).toBe(JSON.stringify(fixtureReleaseRegistry45().retained));
        expect(JSON.stringify(all.slice(0, 46))).toBe(JSON.stringify(fixtureReleaseRegistry46().retained));
        expect(JSON.stringify(all.slice(0, 47))).toBe(JSON.stringify(fixtureReleaseRegistry47().retained));
        // Every append preserves earlier records and the deployed tuple's lookup for rollback.
        for (let count = 36; count <= 52; count++) {
            const prior = { ...f.deployment118, releases: all.slice(0, count - 1) };
            const next = { ...f.deployment118, releases: all.slice(0, count) };
            expect(next.releases.slice(0, -1)).toEqual(prior.releases);
            expect(resolveRebaseReleases(next, LOWER_102)).toEqual(resolveRebaseReleases(prior, LOWER_102));
        }
        const entry = { ...f.deployment118, releases: [...all, { ...f.release158, amiId: 'ami-ccccccccccccccccc', recipeVersion: '1.0.59',
            createdAt: '2026-11-15T16:00:00.000Z' }] };
        expect(entry.releases).toHaveLength(53);
        entry.releases.forEach(r => expect(RebaseSourceReleaseSchema.safeParse(r).success).toBe(true));
        // The capacity guard refuses the region (not the byte ceiling, which refuses the whole variable): the map still fits.
        const raw = JSON.stringify({ [entry.region]: entry });
        expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(65536);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: raw }, [entry.region]))
            .toEqual({ ok: false, invalid: [`EZIL_AWS_LIFECYCLE_DEPLOYMENTS.${entry.region}`] });
        expect(() => rebaseReleaseCandidates(entry, LOWER_102)).toThrow(/too_big/);
        expect(() => resolveRebaseReleases(entry, LOWER_102)).toThrow(/too_big/);
        expect(() => attestationRegistry(entry)).toThrow('release_mismatch');
    });

    it('keeps the 65,536-byte deployment-map ceiling at thirty-six records', () => {
        const f = fixtureReleaseRegistry36();
        const entry = { ...f.deployment118, releases: f.retained };
        expect(entry.releases).toHaveLength(36);
        const raw = JSON.stringify({ [entry.region]: entry });
        expect(Buffer.byteLength(raw)).toBeLessThan(65536);
        const atLimit = raw + ' '.repeat(65536 - Buffer.byteLength(raw));
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit }, [entry.region]).ok).toBe(true);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit + ' ' }, [entry.region]).ok).toBe(false);
    });

    it.each(['duplicate target', 'malformed record', 'out of order'])('still rejects %s at the twenty-six-record limit', kind => {
        const f = fixtureReleaseRegistry26(), releases = structuredClone(f.retained);
        if (kind === 'duplicate target') releases[25] = { ...f.release118, createdAt: f.release132.createdAt };
        if (kind === 'malformed record') releases[25] = { ...releases[25]!, amiId: 'malformed' };
        if (kind === 'out of order') [releases[24], releases[25]] = [releases[25]!, releases[24]!];
        expect(releases).toHaveLength(26);
        expect(() => resolveRebaseReleases({ ...f.deployment118, releases }, LOWER_102)).toThrow();
    });

    it('keeps the 65,536-byte deployment-map ceiling at forty-eight records', () => {
        const f = fixtureReleaseRegistry48();
        const entry = { ...f.deployment118, releases: f.retained };
        expect(entry.releases).toHaveLength(48);
        const raw = JSON.stringify({ [entry.region]: entry });
        expect(Buffer.byteLength(raw)).toBeLessThan(65536);
        const atLimit = raw + ' '.repeat(65536 - Buffer.byteLength(raw));
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit }, [entry.region]).ok).toBe(true);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit + ' ' }, [entry.region]).ok).toBe(false);
    });

    it.each(['duplicate target', 'malformed record', 'out of order'])('still rejects %s at the thirty-seven-record limit', kind => {
        const f = fixtureReleaseRegistry37(), releases = structuredClone(f.retained);
        if (kind === 'duplicate target') releases[36] = { ...f.release118, createdAt: f.release143.createdAt };
        if (kind === 'malformed record') releases[36] = { ...releases[36]!, amiId: 'malformed' };
        if (kind === 'out of order') [releases[35], releases[36]] = [releases[36]!, releases[35]!];
        expect(releases).toHaveLength(37);
        expect(() => resolveRebaseReleases({ ...f.deployment118, releases }, LOWER_102)).toThrow();
    });

    it.each(['duplicate target', 'malformed record', 'out of order'])('still rejects %s at the thirty-six-record limit', kind => {
        const f = fixtureReleaseRegistry36(), releases = structuredClone(f.retained);
        if (kind === 'duplicate target') releases[35] = { ...f.release118, createdAt: f.release142.createdAt };
        if (kind === 'malformed record') releases[35] = { ...releases[35]!, amiId: 'malformed' };
        if (kind === 'out of order') [releases[34], releases[35]] = [releases[35]!, releases[34]!];
        expect(releases).toHaveLength(36);
        expect(() => resolveRebaseReleases({ ...f.deployment118, releases }, LOWER_102)).toThrow();
    });

    it.each(['duplicate target', 'malformed record', 'out of order'])('still rejects %s at the thirty-two-record limit', kind => {
        const f = fixtureReleaseRegistry32(), releases = structuredClone(f.retained);
        if (kind === 'duplicate target') releases[31] = { ...f.release118, createdAt: f.release138.createdAt };
        if (kind === 'malformed record') releases[31] = { ...releases[31]!, amiId: 'malformed' };
        if (kind === 'out of order') [releases[30], releases[31]] = [releases[31]!, releases[30]!];
        expect(releases).toHaveLength(32);
        expect(() => resolveRebaseReleases({ ...f.deployment118, releases }, LOWER_102)).toThrow();
    });

    it.each(['duplicate source', 'duplicate target', 'foreign source', 'malformed record', 'mutable workflow', 'out of order'])
    ('still rejects %s within the sixteen-record limit', kind => {
        const f = fixtureReleaseRegistry16(), releases = structuredClone(f.retained);
        if (kind === 'duplicate source') releases[1] = { ...f.release102 };
        if (kind === 'duplicate target') releases[10] = { ...f.release118 };
        if (kind === 'foreign source') releases[0] = { ...f.release102, lowerImageRef: f.release102.lowerImageRef.replace('/desktop@', '/foreign@') };
        if (kind === 'malformed record') releases[4] = { ...releases[4]!, amiId: 'malformed' };
        if (kind === 'mutable workflow') releases[4] = { ...releases[4]!, stateMachineVersionArn: releases[4]!.stateMachineVersionArn.replace(/:[0-9]+$/, ':latest') };
        if (kind === 'out of order') [releases[3], releases[4]] = [releases[4]!, releases[3]!];
        expect(releases).toHaveLength(16);
        expect(() => resolveRebaseReleases({ ...f.deployment118, releases }, LOWER_102)).toThrow();
    });

    it('keeps the 65,536-byte deployment-map ceiling at sixteen records', () => {
        const f = fixtureReleaseRegistry16(), entry = { ...f.deployment118, releases: f.retained };
        const raw = JSON.stringify({ [entry.region]: entry });
        const atLimit = raw + ' '.repeat(65536 - Buffer.byteLength(raw));
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit }, [entry.region]).ok).toBe(true);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit + ' ' }, [entry.region]).ok).toBe(false);
    });

    it('keeps the 65,536-byte deployment-map ceiling at thirty-two records', () => {
        const f = fixtureReleaseRegistry32(), entry = { ...f.deployment118, releases: f.retained };
        const raw = JSON.stringify({ [entry.region]: entry });
        expect(Buffer.byteLength(raw)).toBeLessThan(65536);
        const atLimit = raw + ' '.repeat(65536 - Buffer.byteLength(raw));
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit }, [entry.region]).ok).toBe(true);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: atLimit + ' ' }, [entry.region]).ok).toBe(false);
    });
});

describe('rendered legacy registry at live staging widths (compact at rest, legacy when rendered)', () => {
    // registry_fixture.py measures the same rendered maps; equal byte counts prove this port has the live widths.
    it.each([[48, 60242], [49, 61475], [52, 65174], [53, 66407]] as const)('renders %i records as a %i-byte legacy map', (count, bytes) => {
        const f = fixtureLiveWidthRegistry(count);
        expect(f.releases).toHaveLength(count);
        expect(Buffer.byteLength(f.rendered)).toBe(bytes);
    });

    it.each([49, 52])('reads %i live-width records through every app reader under the unchanged 65,536-byte parse limit', count => {
        const f = fixtureLiveWidthRegistry(count);
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: f.rendered }, [f.region]))
            .toEqual({ ok: true, deployments: { [f.region]: f.deployment } });
        const previous = f.releases.at(-2)!;
        const candidates = rebaseReleaseCandidates(f.entry, previous.lowerImageDigest);
        expect(candidates.sources).toEqual([previous]);
        expect(candidates.target).toEqual(f.releases.at(-1));
        expect(resolveRebaseReleases(f.entry, previous.lowerImageDigest).source).toEqual(previous);
        expect(attestationRegistry(f.entry).releases).toEqual(f.releases);
    });

    it('refuses 53 live-width records at the 65,536-byte parse limit before any registry validation', () => {
        const f = fixtureLiveWidthRegistry(53);
        expect(Buffer.byteLength(f.rendered)).toBeGreaterThan(65536);
        // The whole variable is refused (byte ceiling), not only the region (capacity).
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: f.rendered }, [f.region]))
            .toEqual({ ok: false, invalid: ['EZIL_AWS_LIFECYCLE_DEPLOYMENTS'] });
        // Its first 52 records alone fit and parse, so the byte ceiling and the capacity bind at the same count.
        const fits = fixtureLiveWidthRegistry(52);
        expect(fits.releases).toEqual(f.releases.slice(0, 52));
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: fits.rendered }, [f.region]).ok).toBe(true);
    });
});

describe('compact-1 envelope is never decoded by the app (a raw-rendered envelope fails closed)', () => {
    it('reads the golden legacy list as a control', () => {
        const f = fixtureRegistryCodecCompact1();
        const previous = f.legacy.at(-2)!;
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [f.region]: f.legacyEntry }) }, [f.region]))
            .toEqual({ ok: true, deployments: { [f.region]: f.deployment } });
        expect(rebaseReleaseCandidates(f.legacyEntry, previous.lowerImageDigest).sources).toEqual([previous]);
        expect(attestationRegistry(f.legacyEntry).releases).toEqual(f.legacy);
    });

    it('refuses the golden envelope object in releases in every app reader, never as an empty registry', () => {
        const f = fixtureRegistryCodecCompact1();
        expect(f.compact).toMatchObject({ codec: 'release-registry/compact-1' });
        expect(Array.isArray(f.compact)).toBe(false);
        const previous = f.legacy.at(-2)!;
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [f.region]: f.envelopeEntry }) }, [f.region]))
            .toEqual({ ok: false, invalid: [`EZIL_AWS_LIFECYCLE_DEPLOYMENTS.${f.region}`] });
        expect(() => rebaseReleaseCandidates(f.envelopeEntry, previous.lowerImageDigest)).toThrow(/invalid_type/);
        expect(() => resolveRebaseReleases(f.envelopeEntry, previous.lowerImageDigest)).toThrow(/invalid_type/);
        expect(() => attestationRegistry(f.envelopeEntry)).toThrow('release_mismatch');
        // Contrast: an entry with no releases key reads as no registry, and an empty list is refused. The envelope is neither.
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [f.region]: f.deployment }) }, [f.region]).ok).toBe(true);
        expect(() => rebaseReleaseCandidates({ ...f.deployment, releases: [] }, previous.lowerImageDigest)).toThrow(/too_small/);
    });

    it.each([
        ['an empty object', () => ({})],
        ['an object wrapping the valid legacy list', (legacy: unknown[]) => ({ records: legacy })],
        ['an index-keyed object of the valid legacy records', (legacy: unknown[]) => ({ ...legacy })],
    ] as const)('refuses %s in releases', (_label, shape) => {
        const f = fixtureRegistryCodecCompact1();
        const entry = { ...f.deployment, releases: shape(f.legacy) };
        expect(readLifecycleDeployments({ EZIL_AWS_LIFECYCLE_DEPLOYMENTS: JSON.stringify({ [f.region]: entry }) }, [f.region]).ok).toBe(false);
        expect(() => rebaseReleaseCandidates(entry, f.legacy.at(-2)!.lowerImageDigest)).toThrow();
        expect(() => attestationRegistry(entry)).toThrow('release_mismatch');
    });
});
