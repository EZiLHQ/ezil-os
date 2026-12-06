import { fixtureRebaseRelease } from './aws-intent.test-support';
import type { LifecycleDeployment } from './aws-intent';
import { handleImageRebase, type ImageRebaseRequest } from './aws-rebase-orchestrator';
import { rebaseManifestSha256 } from './aws-rebase-release';
import { createImageJobStore } from './aws-rebase-store';
import { releasedPoolSetup } from './aws-rebase.test-support';
import { withAdmission } from './placement';

export const STAGING_ENROLL = 'https://os-staging.ezil.work/api/compute/aws/enroll';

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

/**
 * One signed retained hop on os-staging with the AWS pause ON (`EZIL_AWS_KILL_SWITCH=1`): the released-pool source on the
 * fixture's source lower, retained = the fixture's target release, active = one record later. The approval carries a
 * `pausedLaunchExpiresAt` `windowMs` after the business clock at setup (default 1 h).
 *
 * Two clocks: `deps.now` is the business clock the orchestrator samples BEFORE any lock wait; the store's `wallClock` is
 * `deps.now() + skew` and is read only under the admission lock. Tests move `skew` (or hold the admission lock with
 * `holdAdmissionLock` while moving it) to model time passing during a lock wait.
 */
export function pausedRetainedSetup(options: { windowMs?: number } = {}) {
    const s = releasedPoolSetup();
    const env = s.deps.env;
    const retainedDeployment = s.source.deployment;
    const activeDeployment = successor(retainedDeployment, 'd', 49);
    const retained = manifest(retainedDeployment), active = manifest(activeDeployment);
    const record = { ...activeDeployment, releases: [manifest(s.provisioned), retained, active] };
    let skew = 0;
    const wallClock = () => new Date(s.deps.now().getTime() + skew);
    const approval: Record<string, unknown> = { schemaVersion: 1, computerId: s.source.computerId, ownerUserId: s.owner,
        sourceGeneration: s.source.sourceGeneration, sourceLeaseEpoch: s.source.sourceLeaseEpoch,
        sourceFenceToken: s.source.sourceFenceToken, sourceLowerDigest: s.source.fromDigest,
        activeManifestSha256: rebaseManifestSha256(active), retainedManifestSha256: rebaseManifestSha256(retained),
        pausedLaunchExpiresAt: new Date(s.deps.now().getTime() + (options.windowMs ?? 3_600_000)).toISOString() };
    const apply = () => {
        env.EZIL_AWS_RETAINED_REBASE_APPROVAL = JSON.stringify(approval);
        env.EZIL_AWS_LIFECYCLE_DEPLOYMENTS = JSON.stringify({ [record.region]: record });
    };
    Object.assign(env, { EZIL_AWS_ENROLL_URL: STAGING_ENROLL, EZIL_AWS_KILL_SWITCH: '1' });
    s.deps.allowRetainedTarget = true;
    s.deps.store = createImageJobStore(s.fake.db, env, async () => false, wallClock);
    apply();
    const request = (operation: 'plan' | 'prepare', overrides: Partial<ImageRebaseRequest> = {}) => ({
        schemaVersion: 1, operation, computerId: s.source.computerId, jobId: null,
        retainedTargetManifestSha256: approval.retainedManifestSha256 as string, sourceRetirementExecutionArn: s.releaseArn, ...overrides,
    });
    const signed = (operation: 'plan' | 'prepare', overrides: Partial<ImageRebaseRequest> = {}) => handleImageRebase(s.deps, request(operation, overrides));
    /** Signed prepare, a SUCCEEDED preparation and its reconcile: the retained job at `snapshot_ready`, nothing launched. */
    const toSnapshotReady = async () => {
        const jobId = (await signed('prepare')).body.jobId!;
        await s.completePreparation();
        await signed('prepare', { jobId });
        return jobId;
    };
    /** A concurrent admission transaction holding the global admission lock until the returned `release()` resolves. */
    const holdAdmissionLock = async () => {
        let acquired!: () => void, release!: () => void;
        const taken = new Promise<void>(resolve => { acquired = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        const done = withAdmission(s.fake.db, async () => { acquired(); await held; });
        await taken;
        return async () => { release(); await done; };
    };
    return { ...s, env, approval, apply, record, retained, active, retainedDeployment, activeDeployment, request, signed,
        toSnapshotReady, holdAdmissionLock, wallClock, setSkew: (ms: number) => { skew = ms; },
        launch: (jobId: string) => s.run('launch', jobId), verify: (jobId: string) => s.run('verify', jobId) };
}
