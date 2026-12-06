import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fixtureRebaseDeployments, fixtureRebaseRelease } from './aws-intent.test-support';
import type { LifecycleDeployment, SourceLifecycleDeployment } from './aws-intent';
import type { RebaseRelease, RebaseSourceRelease } from './aws-rebase-release';

// Synthetic pins reuse local fixtures; full digests retain the contract's prefixes.
export const LOWER_102 = 'sha256:' + '8dbc'.padEnd(64, '0');
export const LOWER_105 = 'sha256:' + '34ac'.padEnd(64, '0');
export const PREMIUM_LOWER = 'sha256:' + '0769'.padEnd(64, '0');

export function fixtureReleaseRegistry106() {
    const base = fixtureRebaseDeployments();
    const deployment102: SourceLifecycleDeployment = {
        ...base.sourceDeployment, lowerImageDigest: LOWER_102, previousLowerImageDigest: null,
        launchTemplateId: 'lt-22222222222222222', launchTemplateVersion: '3',
        stateMachineVersionArn: base.sourceDeployment.stateMachineVersionArn.replace(/:2$/, ':8'),
        preparationStateMachineVersionArn: null, recoveryStateMachineVersionArn: null,
    };
    const deployment105: LifecycleDeployment = {
        ...base.deployment, lowerImageDigest: LOWER_105, previousLowerImageDigest: LOWER_102,
        amiId: 'ami-55555555555555555', launchTemplateVersion: '4',
        stateMachineVersionArn: base.deployment.stateMachineVersionArn.replace(/:1$/, ':9'),
    };
    const deployment106: LifecycleDeployment = {
        ...deployment105, amiId: 'ami-66666666666666666', launchTemplateVersion: '5',
        stateMachineVersionArn: deployment105.stateMachineVersionArn.replace(/:9$/, ':10'),
        preparationStateMachineVersionArn: deployment105.preparationStateMachineVersionArn!.replace(/:1$/, ':2'),
        recoveryStateMachineVersionArn: deployment105.recoveryStateMachineVersionArn!.replace(/:1$/, ':2'),
    };
    const release102: RebaseSourceRelease = {
        ...fixtureRebaseRelease(deployment102), recipeVersion: '1.0.2', createdAt: '2026-10-20T10:00:00.000Z',
    };
    const base105 = fixtureRebaseRelease(deployment105);
    const release105: RebaseRelease = {
        ...base105, recipeVersion: '1.0.5', createdAt: '2026-10-21T10:00:00.000Z',
        lowerImageRef: base105.previousLowerImageRef!, previousLowerImageRef: release102.lowerImageRef,
    };
    const release106: RebaseRelease = {
        ...fixtureRebaseRelease(deployment106), recipeVersion: '1.0.6', createdAt: '2026-10-22T10:00:00.000Z',
        lowerImageRef: release105.lowerImageRef, previousLowerImageRef: release102.lowerImageRef,
    };
    const releases = [release102, release105, release106];
    return { deployment102, deployment105, deployment106, release102, release105, release106, releases,
        entry: { ...deployment106, releases }, repository: release106.lowerImageRef.split('@')[0]! };
}

/** Synthetic successor makes 34ac eligible, so tests can inspect the selected immutable source. */
export function fixtureSharedLowerSuccessor() {
    const f = fixtureReleaseRegistry106();
    const deployment = { ...f.deployment106, amiId: 'ami-77777777777777777',
        lowerImageDigest: 'sha256:' + '7'.repeat(64), previousLowerImageDigest: LOWER_105 };
    const target: RebaseRelease = { ...f.release106, amiId: deployment.amiId, lowerImageDigest: deployment.lowerImageDigest,
        previousLowerImageDigest: deployment.previousLowerImageDigest, recipeVersion: '1.0.7',
        lowerImageRef: `${f.repository}@${deployment.lowerImageDigest}`, previousLowerImageRef: f.release105.lowerImageRef,
        createdAt: '2026-10-22T11:00:00.000Z' };
    return { ...f, deployment, target, entry: { ...deployment, releases: [...f.releases, target] } };
}

/** Offline capacity fixture: 1.0.16 is the tenth record, corrective 1.0.17 the eleventh, the next train the twelfth.
 * Pins are synthetic, not live evidence. */
export function fixtureReleaseRegistry12() {
    const f = fixtureReleaseRegistry106();
    const retained = [...f.releases];
    for (const n of [7, 8, 9, 10, 11, 13, 16, 17, 18]) retained.push({ ...f.release106,
        amiId: `ami-${n.toString(16).padStart(17, '0')}`, recipeVersion: `1.0.${n}`,
        launchTemplateVersion: String(n),
        stateMachineVersionArn: f.release106.stateMachineVersionArn.replace(/:[0-9]+$/, `:${n + 10}`),
        preparationStateMachineVersionArn: f.release106.preparationStateMachineVersionArn.replace(/:[0-9]+$/, `:${n}`),
        recoveryStateMachineVersionArn: f.release106.recoveryStateMachineVersionArn.replace(/:[0-9]+$/, `:${n}`),
        createdAt: `2026-10-23T${String(n).padStart(2, '0')}:00:00.000Z`,
    });
    const release116 = retained[9]!, release117 = retained[10]!, release118 = retained[11]!;
    const deploymentFor = (r: RebaseSourceRelease): LifecycleDeployment => ({ ...f.deployment106,
        amiId: r.amiId, launchTemplateVersion: r.launchTemplateVersion, stateMachineVersionArn: r.stateMachineVersionArn,
        preparationStateMachineVersionArn: r.preparationStateMachineVersionArn!, recoveryStateMachineVersionArn: r.recoveryStateMachineVersionArn! });
    return { ...f, retained, release116, release117, release118,
        deployment116: deploymentFor(release116), deployment117: deploymentFor(release117), deployment118: deploymentFor(release118) };
}

/** Synthetic thirteenth record; not actual 1.0.19 release proof. */
export function fixtureReleaseRegistry13() {
    const f = fixtureReleaseRegistry12();
    const release119 = { ...f.release118, amiId: 'ami-00000000000000013', recipeVersion: '1.0.19',
        createdAt: '2026-10-23T19:00:00.000Z' };
    return { ...f, release119, retained: [...f.retained, release119],
        deployment119: { ...f.deployment118, amiId: release119.amiId } };
}

/** Synthetic fourteenth record; not actual 1.0.20 release proof. */
export function fixtureReleaseRegistry14() {
    const f = fixtureReleaseRegistry13();
    const release120 = { ...f.release119, amiId: 'ami-00000000000000014', recipeVersion: '1.0.20',
        createdAt: '2026-10-23T20:00:00.000Z' };
    return { ...f, release120, retained: [...f.retained, release120],
        deployment120: { ...f.deployment119, amiId: release120.amiId } };
}

/** Synthetic fifteenth record; not actual 1.0.21 release proof. */
export function fixtureReleaseRegistry15() {
    const f = fixtureReleaseRegistry14();
    const release121 = { ...f.release120, amiId: 'ami-00000000000000015', recipeVersion: '1.0.21',
        createdAt: '2026-10-24T20:00:00.000Z' };
    return { ...f, release121, retained: [...f.retained, release121],
        deployment121: { ...f.deployment120, amiId: release121.amiId } };
}

/** Synthetic sixteenth record; not actual 1.0.22 release proof. */
export function fixtureReleaseRegistry16() {
    const f = fixtureReleaseRegistry15();
    const release122 = { ...f.release121, amiId: 'ami-00000000000000016', recipeVersion: '1.0.22',
        createdAt: '2026-10-25T20:00:00.000Z' };
    return { ...f, release122, retained: [...f.retained, release122],
        deployment122: { ...f.deployment121, amiId: release122.amiId } };
}

/** Synthetic seventeenth and eighteenth records; not actual release proof. */
export function fixtureReleaseRegistry18() {
    const f = fixtureReleaseRegistry16();
    const release123 = { ...f.release122, amiId: 'ami-00000000000000017', recipeVersion: '1.0.23',
        createdAt: '2026-10-26T20:00:00.000Z' };
    const release124 = { ...release123, amiId: 'ami-00000000000000018', recipeVersion: '1.0.24',
        createdAt: '2026-10-27T20:00:00.000Z' };
    return { ...f, release123, release124, retained: [...f.retained, release123, release124],
        deployment124: { ...f.deployment122, amiId: release124.amiId } };
}

/** Synthetic nineteenth maintenance record; not actual 1.0.25 release proof. */
export function fixtureReleaseRegistry19() {
    const f = fixtureReleaseRegistry18();
    const release125 = { ...f.release124, amiId: 'ami-00000000000000019', recipeVersion: '1.0.25',
        previousLowerImageDigest: null, previousLowerImageRef: null, createdAt: '2026-10-28T20:00:00.000Z' };
    return { ...f, release125, retained: [...f.retained, release125],
        deployment125: { ...f.deployment124, amiId: release125.amiId, previousLowerImageDigest: null } };
}

/** Synthetic twentieth to twenty-fourth normal records; not actual 1.0.26+ release proof.
 * The hashed readback no longer bounds the registry, only the count cap and the 65,536-byte secret do. */
export function fixtureReleaseRegistry24() {
    const f = fixtureReleaseRegistry19();
    const later = [26, 27, 28, 29, 30].map((n, i) => ({ ...f.release124, amiId: `ami-${String(20 + i).padStart(17, '0')}`,
        recipeVersion: `1.0.${n}`, createdAt: `2026-11-0${1 + i}T20:00:00.000Z` }));
    const release130 = later[4]!;
    return { ...f, later, release130, retained: [...f.retained, ...later],
        deployment130: { ...f.deployment124, amiId: release130.amiId } };
}

/** Synthetic twenty-fifth normal record; not actual release proof. */
export function fixtureReleaseRegistry25() {
    const f = fixtureReleaseRegistry24();
    const release131 = { ...f.release130, amiId: 'ami-00000000000000025', recipeVersion: '1.0.31',
        createdAt: '2026-11-06T20:00:00.000Z' };
    return { ...f, release131, retained: [...f.retained, release131],
        deployment131: { ...f.deployment130, amiId: release131.amiId } };
}

/** Synthetic twenty-sixth normal record; not actual release proof. */
export function fixtureReleaseRegistry26() {
    const f = fixtureReleaseRegistry25();
    const release132 = { ...f.release131, amiId: 'ami-00000000000000026', recipeVersion: '1.0.32',
        createdAt: '2026-11-07T20:00:00.000Z' };
    return { ...f, release132, retained: [...f.retained, release132],
        deployment132: { ...f.deployment131, amiId: release132.amiId } };
}

/** Synthetic twenty-seventh normal record; not actual release proof. */
export function fixtureReleaseRegistry27() {
    const f = fixtureReleaseRegistry26();
    const release133 = { ...f.release132, amiId: 'ami-00000000000000027', recipeVersion: '1.0.33',
        createdAt: '2026-11-08T20:00:00.000Z' };
    return { ...f, release133, retained: [...f.retained, release133],
        deployment133: { ...f.deployment132, amiId: release133.amiId } };
}


/** Synthetic twenty-eighth and twenty-ninth records; not actual release proof. */
export function fixtureReleaseRegistry29() {
    const f = fixtureReleaseRegistry27();
    const release134 = { ...f.release133, amiId: 'ami-00000000000000028', recipeVersion: '1.0.34',
        createdAt: '2026-11-09T20:00:00.000Z' };
    const release135 = { ...release134, amiId: 'ami-00000000000000029', recipeVersion: '1.0.35',
        createdAt: '2026-11-10T20:00:00.000Z' };
    return { ...f, release134, release135, retained: [...f.retained, release134, release135],
        deployment135: { ...f.deployment133, amiId: release135.amiId } };
}

/** Synthetic thirtieth record; not actual release proof. */
export function fixtureReleaseRegistry30() {
    const f = fixtureReleaseRegistry29();
    const release136 = { ...f.release135, amiId: 'ami-00000000000000030', recipeVersion: '1.0.36',
        createdAt: '2026-11-11T20:00:00.000Z' };
    return { ...f, release136, retained: [...f.retained, release136],
        deployment136: { ...f.deployment135, amiId: release136.amiId } };
}

/** Synthetic thirty-first record; not actual release proof. */
export function fixtureReleaseRegistry31() {
    const f = fixtureReleaseRegistry30();
    const release137 = { ...f.release136, amiId: 'ami-00000000000000031', recipeVersion: '1.0.37',
        createdAt: '2026-11-12T20:00:00.000Z' };
    return { ...f, release137, retained: [...f.retained, release137],
        deployment137: { ...f.deployment136, amiId: release137.amiId } };
}

/** Synthetic thirty-second record; not actual release proof. */
export function fixtureReleaseRegistry32() {
    const f = fixtureReleaseRegistry31();
    const release138 = { ...f.release137, amiId: 'ami-00000000000000032', recipeVersion: '1.0.38',
        createdAt: '2026-11-13T20:00:00.000Z' };
    return { ...f, release138, retained: [...f.retained, release138],
        deployment138: { ...f.deployment137, amiId: release138.amiId } };
}

/** Synthetic thirty-third through thirty-sixth records appended after the thirty-two; not actual release proof. */
export function fixtureReleaseRegistry36() {
    const f = fixtureReleaseRegistry32();
    const release139 = { ...f.release138, amiId: 'ami-00000000000000033', recipeVersion: '1.0.39', createdAt: '2026-11-14T20:00:00.000Z' };
    const release140 = { ...f.release138, amiId: 'ami-00000000000000034', recipeVersion: '1.0.40', createdAt: '2026-11-14T21:00:00.000Z' };
    const release141 = { ...f.release138, amiId: 'ami-00000000000000035', recipeVersion: '1.0.41', createdAt: '2026-11-14T22:00:00.000Z' };
    const release142 = { ...f.release138, amiId: 'ami-00000000000000036', recipeVersion: '1.0.42', createdAt: '2026-11-14T23:00:00.000Z' };
    return { ...f, release139, release140, release141, release142,
        retained: [...f.retained, release139, release140, release141, release142],
        deployment142: { ...f.deployment138, amiId: release142.amiId } };
}

/** Synthetic thirty-seventh record appended after the thirty-six; not actual release proof. */
export function fixtureReleaseRegistry37() {
    const f = fixtureReleaseRegistry36();
    const release143 = { ...f.release142, amiId: 'ami-00000000000000037', recipeVersion: '1.0.43', createdAt: '2026-11-15T00:00:00.000Z' };
    return { ...f, release143, retained: [...f.retained, release143],
        deployment143: { ...f.deployment142, amiId: release143.amiId } };
}

/** Synthetic thirty-eighth record appended after the thirty-seven; not actual release proof. */
export function fixtureReleaseRegistry38() {
    const f = fixtureReleaseRegistry37();
    const release144 = { ...f.release143, amiId: 'ami-00000000000000038', recipeVersion: '1.0.44', createdAt: '2026-11-15T01:00:00.000Z' };
    return { ...f, release144, retained: [...f.retained, release144],
        deployment144: { ...f.deployment143, amiId: release144.amiId } };
}

/** Synthetic thirty-ninth record appended after the thirty-eight. */
export function fixtureReleaseRegistry39() {
    const f = fixtureReleaseRegistry38();
    const release145 = { ...f.release144, amiId: 'ami-00000000000000039', recipeVersion: '1.0.45', createdAt: '2026-11-15T02:00:00.000Z' };
    return { ...f, release145, retained: [...f.retained, release145] };
}

/** Synthetic fortieth record extending the existing prefix. */
export function fixtureReleaseRegistry40() {
    const f = fixtureReleaseRegistry39();
    const release146 = { ...f.release145, amiId: 'ami-00000000000000040', recipeVersion: '1.0.46', createdAt: '2026-11-15T03:00:00.000Z' };
    return { ...f, release146, retained: [...f.retained, release146] };
}

/** Synthetic forty-first record extending the existing prefix. */
export function fixtureReleaseRegistry41() {
    const f = fixtureReleaseRegistry40();
    const release147 = { ...f.release146, amiId: 'ami-00000000000000041', recipeVersion: '1.0.47', createdAt: '2026-11-15T04:00:00.000Z' };
    return { ...f, release147, retained: [...f.retained, release147] };
}

/** Synthetic forty-second record extending the existing prefix. */
export function fixtureReleaseRegistry42() {
    const f = fixtureReleaseRegistry41();
    const release148 = { ...f.release147, amiId: 'ami-00000000000000042', recipeVersion: '1.0.48', createdAt: '2026-11-15T05:00:00.000Z' };
    return { ...f, release148, retained: [...f.retained, release148] };
}

/** Synthetic forty-third record extending the existing prefix. */
export function fixtureReleaseRegistry43() {
    const f = fixtureReleaseRegistry42();
    const release149 = { ...f.release148, amiId: 'ami-00000000000000043', recipeVersion: '1.0.49', createdAt: '2026-11-15T06:00:00.000Z' };
    return { ...f, release149, retained: [...f.retained, release149] };
}

/** Synthetic forty-fourth record extending the same retained prefix. */
export function fixtureReleaseRegistry44() {
    const f = fixtureReleaseRegistry43();
    const release150 = { ...f.release149, amiId: 'ami-00000000000000044', recipeVersion: '1.0.50', createdAt: '2026-11-15T07:00:00.000Z' };
    return { ...f, release150, retained: [...f.retained, release150] };
}

/** Synthetic forty-fifth record extending the same retained prefix. */
export function fixtureReleaseRegistry45() {
    const f = fixtureReleaseRegistry44();
    const release151 = { ...f.release150, amiId: 'ami-00000000000000045', recipeVersion: '1.0.51', createdAt: '2026-11-15T08:00:00.000Z' };
    return { ...f, release151, retained: [...f.retained, release151] };
}

/** Synthetic forty-sixth record extending the same retained prefix. */
export function fixtureReleaseRegistry46() {
    const f = fixtureReleaseRegistry45();
    const release152 = { ...f.release151, amiId: 'ami-00000000000000046', recipeVersion: '1.0.52', createdAt: '2026-11-15T09:00:00.000Z' };
    return { ...f, release152, retained: [...f.retained, release152] };
}

/** Synthetic forty-seventh record extending the same retained prefix. */
export function fixtureReleaseRegistry47() {
    const f = fixtureReleaseRegistry46();
    const release153 = { ...f.release152, amiId: 'ami-00000000000000047', recipeVersion: '1.0.53', createdAt: '2026-11-15T10:00:00.000Z' };
    return { ...f, release153, retained: [...f.retained, release153] };
}

/** Synthetic forty-eighth record extending the same retained prefix. */
export function fixtureReleaseRegistry48() {
    const f = fixtureReleaseRegistry47();
    const release154 = { ...f.release153, amiId: 'ami-00000000000000048', recipeVersion: '1.0.54', createdAt: '2026-11-15T11:00:00.000Z' };
    return { ...f, release154, retained: [...f.retained, release154] };
}

/** Synthetic forty-ninth through fifty-second records extending the same retained prefix; not actual release proof. */
export function fixtureReleaseRegistry52() {
    const f = fixtureReleaseRegistry48();
    const release155 = { ...f.release154, amiId: 'ami-00000000000000049', recipeVersion: '1.0.55', createdAt: '2026-11-15T12:00:00.000Z' };
    const release156 = { ...f.release154, amiId: 'ami-00000000000000050', recipeVersion: '1.0.56', createdAt: '2026-11-15T13:00:00.000Z' };
    const release157 = { ...f.release154, amiId: 'ami-00000000000000051', recipeVersion: '1.0.57', createdAt: '2026-11-15T14:00:00.000Z' };
    const release158 = { ...f.release154, amiId: 'ami-00000000000000052', recipeVersion: '1.0.58', createdAt: '2026-11-15T15:00:00.000Z' };
    return { ...f, release155, release156, release157, release158,
        retained: [...f.retained, release155, release156, release157, release158] };
}

// Live staging field widths (deploy/aws/mum/tests/registry_fixture.py, json-tool.py mum profile). Every value derived
// from them is synthetic; only the widths match the live records.
const LIVE = { accountId: '452630323510', region: 'ap-south-1', namespace: 'mum', launchTemplateId: 'lt-06f691fc1e4dfe3cc',
    repository: '452630323510.dkr.ecr.ap-south-1.amazonaws.com/ezil-mum-foundation-applicationimages439f25f1-milwdio3nbs6' } as const;
const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
const two = (n: number) => String(n).padStart(2, '0');

/** registry_fixture.record: the n-th synthetic release (n < 80 keeps every version two digits wide, as live). */
function liveWidthRecord(n: number, previousDigest: string | null): RebaseRelease {
    const lower = `sha256:${hex(n + 1, 64)}`, previous = previousDigest ?? `sha256:${hex(n + 4096, 64)}`;
    const arn = (machine: string) => `arn:aws:states:${LIVE.region}:${LIVE.accountId}:stateMachine:ezil-${LIVE.namespace}-${machine}:${10 + n}`;
    return { schemaVersion: 1, accountId: LIVE.accountId, region: LIVE.region, namespace: LIVE.namespace,
        amiId: `ami-${hex(n + 1, 17)}`, recipeVersion: `1.0.${20 + n}`,
        lowerImageDigest: lower, lowerImageRef: `${LIVE.repository}@${lower}`,
        previousLowerImageDigest: previous, previousLowerImageRef: `${LIVE.repository}@${previous}`, agentCommit: hex(n + 1, 40),
        stateMachineVersionArn: arn('lifecycle'), preparationStateMachineVersionArn: arn('rebase-preparation'), recoveryStateMachineVersionArn: arn('recovery'),
        launchTemplateId: LIVE.launchTemplateId, launchTemplateVersion: String(10 + n),
        createdAt: `2026-11-${two(1 + Math.floor(n / 24))}T${two(n % 24)}:00:00.000Z` };
}

/** registry_fixture.deployment: live-width network fields and the newest (fully image-enabled) record's tuple, key order as there. */
function liveWidthDeployment(last: RebaseSourceRelease): LifecycleDeployment {
    return { accountId: LIVE.accountId, region: LIVE.region, namespace: LIVE.namespace, zoneId: 'aps1-az1',
        subnetId: 'subnet-' + '1'.repeat(17), securityGroupId: 'sg-' + '2'.repeat(17), instanceTypes: ['m6i.large', 'm6i.xlarge', 'm6i.2xlarge'],
        storage: { rootDeviceName: '/dev/sda1', rootGiB: 30, dataMinGiB: 20, dataMaxGiB: 100 },
        dataKeyArn: `arn:aws:kms:${LIVE.region}:${LIVE.accountId}:key/${'3'.repeat(8)}-3333-3333-3333-${'3'.repeat(12)}`,
        launchTemplateId: LIVE.launchTemplateId, amiId: last.amiId, launchTemplateVersion: last.launchTemplateVersion,
        stateMachineVersionArn: last.stateMachineVersionArn, lowerImageDigest: last.lowerImageDigest,
        previousLowerImageDigest: last.previousLowerImageDigest,
        preparationStateMachineVersionArn: last.preparationStateMachineVersionArn!, recoveryStateMachineVersionArn: last.recoveryStateMachineVersionArn! };
}

/**
 * `count` chained releases at live widths (registry_fixture.history) and the rendered legacy deployment map the app reads:
 * the compact JSON `{region: {...deployment, releases}}` that render-env.py writes to app.env.
 */
export function fixtureLiveWidthRegistry(count: number) {
    const releases: RebaseRelease[] = [];
    for (let n = 0; n < count; n++) releases.push(liveWidthRecord(n, releases.at(-1)?.lowerImageDigest ?? null));
    const deployment = liveWidthDeployment(releases.at(-1)!);
    const entry = { ...deployment, releases };
    return { deployment, releases, entry, region: LIVE.region, rendered: JSON.stringify({ [LIVE.region]: entry }) };
}

/** The shared golden fixture of the at-rest codec (deploy/aws/mum/REGISTRY-CODEC.md), read as data: the app has no decoder. */
export function fixtureRegistryCodecCompact1() {
    const golden = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../../deploy/aws/mum/fixtures/registry-codec-compact-1.json'), 'utf8')) as {
        legacy: RebaseSourceRelease[]; compact: Record<string, unknown> };
    const deployment = liveWidthDeployment(golden.legacy.at(-1)!);
    return { deployment, legacy: golden.legacy, compact: golden.compact, region: LIVE.region,
        legacyEntry: { ...deployment, releases: golden.legacy }, envelopeEntry: { ...deployment, releases: golden.compact } };
}
