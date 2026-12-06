import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LifecycleDeploymentSchema, SourceLifecycleDeploymentSchema, type SourceLifecycleDeployment, type LifecycleDeployment } from './aws-intent';
import { AWS_REGION_PATTERN } from './aws-config';
import { parseRebaseJson, RebaseDigest, RebaseTime } from './aws-rebase-json';

/** The release registry's capacity in billing staging (namespace mum), where the secret may hold it as compact-1. */
export const REBASE_RELEASE_REGISTRY_CAPACITY = 52;
/** Every other namespace (production prd) keeps the existing 48-record legacy limit: the codec is staging-only. */
export const PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY = 48;
/** The limit this build enforces for a deployment's namespace, shared with the NULL-lower attestation reader. */
export function rebaseRegistryCapacity(namespace: unknown): number {
    return namespace === 'mum' ? REBASE_RELEASE_REGISTRY_CAPACITY : PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY;
}
/** The limit for the configured deployments map: staging's only when every namespaced entry is mum, else 48. */
export function deployedRegistryCapacity(raw: string | undefined): number {
    try {
        const parsed = raw === undefined ? undefined : parseRebaseJson(raw, 65536);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY;
        const namespaces = Object.values(parsed as Record<string, unknown>).flatMap(entry =>
            entry && typeof entry === 'object' && 'namespace' in entry ? [(entry as { namespace: unknown }).namespace] : []);
        return namespaces.length > 0 && namespaces.every(n => n === 'mum') ? REBASE_RELEASE_REGISTRY_CAPACITY : PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY;
    } catch {
        return PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY;
    }
}
const version = z.string().max(300).regex(/^arn:aws:states:[a-z0-9-]+:[0-9]{12}:stateMachine:[A-Za-z0-9_-]{1,80}:[1-9][0-9]*$/);
const ref = z.string().max(512).regex(/^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/);
const releaseObject = z.object({
    schemaVersion: z.literal(1), accountId: z.string().regex(/^[0-9]{12}$/), region: z.string().regex(AWS_REGION_PATTERN),
    namespace: z.string().regex(/^[a-z][a-z0-9]{0,20}$/), amiId: z.string().regex(/^ami-[0-9a-f]{17}$/),
    recipeVersion: z.string().regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/)
        .refine(v => v.split('.').every(n => Number(n) <= 1073741823)),
    lowerImageDigest: RebaseDigest, lowerImageRef: ref, previousLowerImageDigest: RebaseDigest.nullable(), previousLowerImageRef: ref.nullable(),
    agentCommit: z.string().regex(/^[0-9a-f]{40}$/), stateMachineVersionArn: version,
    preparationStateMachineVersionArn: version, recoveryStateMachineVersionArn: version,
    launchTemplateId: z.string().regex(/^lt-[0-9a-f]{17}$/), launchTemplateVersion: z.string().regex(/^[1-9][0-9]{0,9}$/), createdAt: RebaseTime,
}).strict();
function refineRelease(r: z.infer<typeof sourceObject>, ctx: z.RefinementCtx) {
    const fail = () => ctx.addIssue({ code: 'custom', message: 'release_mismatch' });
    if (['identity', 'operators', 'operator', 'admin', 'root', 'ops', 'deploy', 'boundary', 'aws', 'service'].includes(r.namespace)) fail();
    if ((r.previousLowerImageDigest === null) !== (r.previousLowerImageRef === null) || r.lowerImageDigest === r.previousLowerImageDigest) fail();
    const repository = r.lowerImageRef.split('@')[0]!;
    if (!repository.startsWith(`${r.accountId}.dkr.ecr.${r.region}.amazonaws.com/`)
        || repository.split('.amazonaws.com/').length !== 2 || (r.previousLowerImageRef && r.previousLowerImageRef.split('@')[0] !== repository)) fail();
    for (const [field, name] of [['stateMachineVersionArn', 'lifecycle'], ['preparationStateMachineVersionArn', 'rebase-preparation'], ['recoveryStateMachineVersionArn', 'recovery']] as const) {
        const prefix = `arn:aws:states:${r.region}:${r.accountId}:stateMachine:ezil-${r.namespace}-${name}:`;
        if (r[field] !== null && (!r[field]!.startsWith(prefix) || !/^[1-9][0-9]*$/.test(r[field]!.slice(prefix.length)))) fail();
    }
}
const sourceObject = releaseObject.extend({ preparationStateMachineVersionArn: version.nullable(), recoveryStateMachineVersionArn: version.nullable() });
export const RebaseReleaseSchema = releaseObject.superRefine(refineRelease);
export const RebaseSourceReleaseSchema = sourceObject.superRefine(refineRelease);
export type RebaseSourceRelease = z.infer<typeof RebaseSourceReleaseSchema>;
export type RebaseRelease = z.infer<typeof RebaseReleaseSchema>;

/** Approved repository is supplied by reviewed operator evidence, never an inferred registry digest. */
export function parseRebaseRelease(raw: unknown, deployment: LifecycleDeployment, approvedRepositoryUri: string): RebaseRelease {
    const r = RebaseReleaseSchema.parse(typeof raw === 'string' ? parseRebaseJson(raw) : raw);
    if (Buffer.byteLength(JSON.stringify(r)) > 16384) throw new Error('release_mismatch');
    const d = LifecycleDeploymentSchema.parse(deployment);
    const keys = ['accountId', 'region', 'namespace', 'amiId', 'lowerImageDigest', 'previousLowerImageDigest', 'stateMachineVersionArn',
        'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn', 'launchTemplateId', 'launchTemplateVersion'] as const;
    if (keys.some(k => r[k] !== d[k]) || r.lowerImageRef.split('@')[0] !== approvedRepositoryUri) throw new Error('release_mismatch');
    return r;
}

/** A deployment's full release tuple: the target's identity, and a released pool host's recorded launch (R2). */
const BOOT_TUPLE = ['accountId', 'region', 'namespace', 'amiId', 'launchTemplateId', 'launchTemplateVersion', 'stateMachineVersionArn'] as const;
const IMAGE_TUPLE = ['lowerImageDigest', 'previousLowerImageDigest', 'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn'] as const;
const TUPLE = [...BOOT_TUPLE, ...IMAGE_TUPLE] as const;
export interface RetainedRebaseManifestPins {
    activeManifestSha256: string;
    retainedManifestSha256: string;
    interveningManifestSha256?: string;
    /** After `interveningManifestSha256`, never alone. */
    secondInterveningManifestSha256?: string;
}

/** Release records are flat and ASCII. Canonicalize named fields independently of registry key order. */
export function rebaseManifestSha256(release: RebaseRelease): string {
    const checked = RebaseReleaseSchema.parse(release);
    const canonical = JSON.stringify(Object.fromEntries(Object.keys(checked).sort().map(key => [key, checked[key as keyof RebaseRelease]])));
    return createHash('sha256').update(canonical).digest('hex');
}

function pinnedManifest(records: RebaseSourceRelease[], sha256: string): RebaseRelease {
    const matches = records.flatMap(record => {
        const full = RebaseReleaseSchema.safeParse(record);
        return full.success && rebaseManifestSha256(full.data) === sha256 ? [full.data] : [];
    });
    if (matches.length !== 1) throw new Error('release_mismatch');
    return matches[0]!;
}

const linksTo = (previous: RebaseRelease, next: RebaseRelease) =>
    next.previousLowerImageDigest === previous.lowerImageDigest && next.previousLowerImageRef === previous.lowerImageRef;

/** Validate registry evidence before deciding whether the source needs an EC2 observation. */
export function rebaseReleaseCandidates(entry: unknown, lowerImageDigest: string | null, pins?: RetainedRebaseManifestPins) {
    if (lowerImageDigest === null) throw new Error('source_digest_unknown');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('release_mismatch');
    const { releases, ...rawDeployment } = entry as Record<string, unknown>;
    const deployment = LifecycleDeploymentSchema.parse(rawDeployment);
    const records = z.array(RebaseSourceReleaseSchema).min(1).max(rebaseRegistryCapacity(deployment.namespace)).parse(releases);
    if (records.some((r, i) => i > 0 && Date.parse(r.createdAt) < Date.parse(records[i - 1]!.createdAt))) throw new Error('release_mismatch');
    const targets = records.filter(r => TUPLE.every(k => r[k] === deployment[k]));
    const sources = records.filter(r => r.lowerImageDigest === lowerImageDigest);
    if (targets.length !== 1 || sources.length === 0) throw new Error('release_mismatch');
    const target = RebaseReleaseSchema.parse(targets[0]);
    const repository = target.lowerImageRef.split('@')[0]!;
    if (!pins) return { sources, target, deployment, repository };

    if (rebaseManifestSha256(target) !== pins.activeManifestSha256) throw new Error('release_mismatch');
    const bridges = [pins.interveningManifestSha256, pins.secondInterveningManifestSha256];
    // The final hop pins the active release itself: a one-record chain with no intervening release.
    const final = pins.retainedManifestSha256 === pins.activeManifestSha256;
    if ((!bridges[0] && bridges[1]) || (final && bridges.some(Boolean))) throw new Error('release_mismatch');
    const retained = pinnedManifest(records, pins.retainedManifestSha256);
    const intervening = bridges.flatMap(sha => sha ? [pinnedManifest(records, sha)] : []);
    const chain = final ? [retained] : [retained, ...intervening, target];
    if (new Set(chain.map(release => release.lowerImageDigest)).size !== chain.length
        || chain.some(release => !(['accountId', 'region', 'namespace', 'launchTemplateId'] as const).every(key => release[key] === target[key])
            || release.lowerImageRef !== `${repository}@${release.lowerImageDigest}`
            || release.previousLowerImageRef !== `${repository}@${release.previousLowerImageDigest}`)) {
        throw new Error('release_mismatch');
    }
    if (retained.previousLowerImageDigest !== lowerImageDigest || chain.some((release, i) => i > 0 && !linksTo(chain[i - 1]!, release))) {
        throw new Error('unsupported_predecessor');
    }
    return { sources, target: retained, deployment: LifecycleDeploymentSchema.parse(sourceDeploymentFor(deployment, retained)), repository };
}

/** A1/B2: an AMI is provider evidence, never HTTP input; a unique lower needs no observation.
 * R2: a released pool host's proven launch tuple selects its record exactly, never an alias by lower or AMI alone. */
export function resolveRebaseReleases(entry: unknown, lowerImageDigest: string | null, observedSourceAmiId?: string, provisioned?: LifecycleDeployment, pins?: RetainedRebaseManifestPins) {
    const { sources, target, deployment, repository } = rebaseReleaseCandidates(entry, lowerImageDigest, pins);
    // Legacy provision documents omitted the whole image group. Validate their original shape; never fill it from a registry record.
    const legacyProvisioned = provisioned && IMAGE_TUPLE.every(k => !Object.prototype.hasOwnProperty.call(provisioned, k));
    if (legacyProvisioned) LifecycleDeploymentSchema.parse(provisioned);
    const matches = provisioned ? sources.filter(r => {
        // Fully image-enabled records and any present image key retain the exact eleven-field requirement.
        const legacySource = legacyProvisioned && (r.preparationStateMachineVersionArn === null || r.recoveryStateMachineVersionArn === null);
        return (legacySource ? BOOT_TUPLE : TUPLE).every(k => r[k] === provisioned[k]);
    }) : sources.length > 1 ? sources.filter(r => r.amiId === observedSourceAmiId) : sources;
    if (matches.length !== 1) throw new Error('release_mismatch');
    const source = matches[0]!;
    if (source.accountId !== target.accountId || source.region !== target.region || source.namespace !== target.namespace
        || source.lowerImageRef.split('@')[0] !== repository) throw new Error('release_mismatch');
    if (target.previousLowerImageDigest !== lowerImageDigest
        || (pins && (source.launchTemplateId !== target.launchTemplateId || target.previousLowerImageRef !== source.lowerImageRef))) {
        throw new Error('unsupported_predecessor');
    }
    return { source, target, deployment, repository };
}

export function parseRebaseSourceRelease(raw: unknown, deployment: SourceLifecycleDeployment, repository: string): RebaseSourceRelease {
    const r = RebaseSourceReleaseSchema.parse(typeof raw === 'string' ? parseRebaseJson(raw) : raw);
    const d = SourceLifecycleDeploymentSchema.parse(deployment);
    if (Buffer.byteLength(JSON.stringify(r)) > 16384 || r.lowerImageRef.split('@')[0] !== repository
        || (['accountId', 'region', 'namespace', 'amiId', 'lowerImageDigest', 'previousLowerImageDigest', 'stateMachineVersionArn',
            'preparationStateMachineVersionArn', 'recoveryStateMachineVersionArn', 'launchTemplateId', 'launchTemplateVersion'] as const).some(k => r[k] !== d[k])) throw new Error('release_mismatch');
    return r;
}
export function sourceDeploymentFor(d: LifecycleDeployment, r: RebaseSourceRelease): SourceLifecycleDeployment {
    return SourceLifecycleDeploymentSchema.parse({ ...d, amiId: r.amiId, launchTemplateId: r.launchTemplateId,
        launchTemplateVersion: r.launchTemplateVersion, stateMachineVersionArn: r.stateMachineVersionArn,
        lowerImageDigest: r.lowerImageDigest, previousLowerImageDigest: r.previousLowerImageDigest,
        preparationStateMachineVersionArn: r.preparationStateMachineVersionArn, recoveryStateMachineVersionArn: r.recoveryStateMachineVersionArn });
}
