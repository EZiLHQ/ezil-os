import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PlacementDb, PlacementExecutor } from './placement';
import { leasePoolHost, markPoolHost, planPool, POOL_MAX_SPARE_AGE_HOURS, POOL_MAX_SPARE_AGE_MS, POOL_POLICY, poolReason, PRD_POOL_POLICY, publishPoolClaim, readPoolClaim, readPoolDemand,
    recordPoolEnrollment, recordPoolReady, readPoolReadinessDiagnostics, retireRefusedPoolLease, type PoolClass, type PoolDemand, type PoolHostState } from './ready-pool';
import { resetPoolPresenceForTests } from './pool-presence';

const NOW = new Date('2026-10-23T12:00:00.123Z');
const c: PoolClass = { region: 'ap-south-1', zoneId: 'aps1-az1', instanceType: 'm6i.large' };
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
// Default: one eligible user online with no computer running, so the class wants one spare.
const demand = (patch: Partial<PoolDemand> = {}): PoolDemand => ({ waiting: 1, opens15m: 0, activeStandard: 1, activePremium: 0,
    bootMinutes: null, spares: 0, vcpuInUse: 0, regionVcpuCap: 40, killSwitch: false, idleReady: [], booting: [], ...patch });
const raw = { id: 'host', generation: '1', ...c, zone_id: c.zoneId, instance_type: c.instanceType,
    instance_id: 'i-pool', state: 'ready', ready_at: NOW.toISOString(), enrolled_at: NOW.toISOString(), leased_at: null,
    leased_computer_id: null, claim_generation: null, claim_lease_epoch: null, claim_fence: null, claim_volume_serial: null };
const claim = { computerId: 'computer', generation: 3, leaseEpoch: 4, fence: 'fence', volumeSerial: 'vol1234' };
function capture(result: unknown = [raw], presence = false) {
    const queries: { sql: string; params: unknown[] }[] = [];
    const db: PlacementExecutor = { execute: async q => { const compiled = new PgDialect().sqlToQuery(q);
        if (compiled.sql.includes("to_regclass('public.ezil_compute_presence')")) return [{ present: presence }];
        if (compiled.sql.includes('to_regclass')) return [{ present: false }];
        queries.push({ sql: compiled.sql.replace(/\s+/g, ' ').trim(), params: compiled.params }); return result; } };
    return { db, queries };
}

describe('P1/P2 pool planning (elastic pool, founder 2026-11-29)', () => {
    it.each([
        ['one user online keeps one spare', {}, 1, 1],
        ['quiet staging keeps nothing', { waiting: 0 }, 0, 0],
        ['a recent open keeps one for whoever follows', { waiting: 0, opens15m: 1 }, 1, 1],
        ['unknown boot defaults to four minutes', { waiting: 0, opens15m: 4, activeStandard: 2 }, 2, 2],
        ['measured p90', { waiting: 0, opens15m: 4, bootMinutes: 1 }, 1, 1],
        ['measured fractional p90', { waiting: 0, opens15m: 10, bootMinutes: 1.5 }, 1, 1],
        ['half of the users online stay warm', { waiting: 4, activeStandard: 4 }, 2, 2],
        ['an odd count rounds up', { waiting: 3, activeStandard: 3 }, 2, 2],
        ['ten users online warm five, four boots per pass', { waiting: 10, activeStandard: 0, activePremium: 10 }, 5, 4],
        ['max of presence and recent opens, not sum', { waiting: 2, activeStandard: 4, opens15m: 8 }, 3, 3],
        ['runaway ceiling and four boots', { waiting: 30, activeStandard: 30, opens15m: 1000 }, 6, 4],
        ['spares never exceed the class claimants', { waiting: 0, opens15m: 60, activeStandard: 2, activePremium: 1 }, 3, 3],
        ['booting already covers target', { spares: 1, vcpuInUse: 2, booting: [{ poolHostId: 'b', createdAt: ago(1) }] }, 1, 0],
        ['mixed ready/booting covers target', { opens15m: 1, spares: 2, vcpuInUse: 4,
            idleReady: [{ poolHostId: 'r', readyAt: ago(1) }], booting: [{ poolHostId: 'b', createdAt: ago(1) }] }, 1, 0],
        ['vcpu includes existing spares', { waiting: 5, activeStandard: 5, spares: 1, vcpuInUse: 8, regionVcpuCap: 10 }, 2, 1],
        ['vcpu floor', { waiting: 5, activeStandard: 5, vcpuInUse: 7, regionVcpuCap: 10 }, 1, 1],
        ['vcpu full', { waiting: 5, activeStandard: 5, spares: 2, vcpuInUse: 10, regionVcpuCap: 10 }, 2, 0],
        ['over cap lowers target', { spares: 2, vcpuInUse: 12, regionVcpuCap: 10 }, 1, 0],
        ['target never negative', { spares: 1, vcpuInUse: 30, regionVcpuCap: 0 }, 0, 0],
        ['kill switch', { waiting: 10, opens15m: 100, activePremium: 100, killSwitch: true }, 0, 0],
    ] as [string, Partial<PoolDemand>, number, number][])('%s', (_, patch, target, provision) => {
        expect(planPool(c, demand(patch), NOW)).toEqual({ target, provision, retire: [], fail: [] });
    });
    it('subscribers alone warm nothing: only someone who could take a spare does', () => {
        expect(planPool(c, demand({ waiting: 0, activeStandard: 30, activePremium: 10 }), NOW).target).toBe(0);
        expect(planPool(c, demand({ waiting: 1, activeStandard: 30, activePremium: 10 }), NOW).target).toBe(1);
    });
    describe('production namespace prd: one m6i.large spare around the clock, elastic above it', () => {
        const deployment = { namespace: 'prd' } as NonNullable<PoolClass['deployment']>;
        const prd = (instanceType: PoolClass['instanceType']): PoolClass => ({ ...c, instanceType, deployment });
        it.each([
            ['no paid users and nobody online', { waiting: 0, activeStandard: 0 }, 1],
            ['subscribers but nobody online', { waiting: 0, activeStandard: 30, activePremium: 10 }, 1],
            ['users online raise it above the floor', { waiting: 6, activeStandard: 6 }, 3],
            ['opens waiting now add to the floor, bounded by claimants', { waiting: 0, activeStandard: 3, pending: 4 }, 4],
            ['the runaway ceiling still binds', { waiting: 40, activeStandard: 40, opens15m: 1000 }, 6],
        ] as [string, Partial<PoolDemand>, number][])('m6i.large: %s', (_, patch, target) => {
            expect(planPool(prd('m6i.large'), demand(patch), NOW).target).toBe(target);
        });
        it.each(['m6i.xlarge', 'm6i.2xlarge'] as const)('%s stays cold while its users are offline', type => {
            expect(planPool(prd(type), demand({ waiting: 0, activeStandard: 5, activePremium: 5 }), NOW).target).toBe(0);
        });
        it('Premium sizes warm while their users are online, up to their ceilings', () => {
            expect(planPool(prd('m6i.xlarge'), demand({ waiting: 2, activeStandard: 0, activePremium: 2 }), NOW).target).toBe(1);
            expect(planPool(prd('m6i.xlarge'), demand({ waiting: 10, activeStandard: 0, activePremium: 10 }), NOW).target).toBe(4);
            expect(planPool(prd('m6i.2xlarge'), demand({ waiting: 10, activeStandard: 0, activePremium: 10 }), NOW).target).toBe(2);
        });
        it('prd ignores an injected staging table; staging (mum) and classes without a deployment have no floor', () => {
            expect(planPool(prd('m6i.large'), demand({ waiting: 0 }), NOW, POOL_POLICY).target).toBe(1);
            const mum = { ...c, instanceType: 'm6i.xlarge' as const, deployment: { namespace: 'mum' } as NonNullable<PoolClass['deployment']> };
            expect(planPool(mum, demand({ waiting: 0, activePremium: 3 }), NOW).target).toBe(0);
            expect(planPool(c, demand({ waiting: 0, activeStandard: 3 }), NOW).target).toBe(0);
            expect(POOL_POLICY['ap-south-1:m6i.large']).toEqual({ minSpares: 0, maxSpares: 6 });
            expect(PRD_POOL_POLICY['ap-south-1:m6i.large']).toEqual({ minSpares: 1, maxSpares: 6 });
        });
        it('an injected table with floors keeps them for non-prd classes (the floor machinery)', () => {
            const floors = { 'ap-south-1:m6i.large': { minSpares: 1, maxSpares: 6 } };
            expect(planPool(c, demand({ waiting: 0, activeStandard: 0 }), NOW, floors).target).toBe(1);
        });
    });
    it('scale-down retires aged excess spares once users leave the class, back to the floor', () => {
        const idleReady = [40, 50, 60].map(n => ({ poolHostId: String(n), readyAt: ago(n) }));
        expect(planPool(c, demand({ spares: 3, idleReady }), NOW)).toMatchObject({ target: 1, retire: ['40', '50'] });
        expect(planPool(c, demand({ waiting: 0, spares: 3, idleReady }), NOW)).toMatchObject({ target: 0, retire: ['40', '50', '60'] });
    });
    it('booting reservations do not permit retiring the sole usable ready host',()=>{
        const d=demand({spares:2,ready:1,vcpuInUse:4,idleReady:[{poolHostId:'ready',readyAt:ago(31)}],booting:[{poolHostId:'boot',createdAt:ago(1)}]});
        expect(planPool(c,d,NOW)).toMatchObject({target:1,provision:0,retire:[]});
    });
    it('with no claimants, prd keeps exactly its floor spare and larger classes none', () => {
        const prd = { ...c, deployment: { namespace: 'prd' } as NonNullable<PoolClass['deployment']> };
        expect(planPool(prd, demand({waiting:0, activeStandard:0, activePremium:0, opens15m:100, vcpuInUse:20}), NOW))
            .toEqual({target:1, provision:1, retire:[], fail:[]});
        expect(planPool({ ...prd, instanceType: 'm6i.xlarge' }, demand({waiting:0, activeStandard:0, activePremium:0, opens15m:100}), NOW).target).toBe(0);
        expect(planPool(prd, demand({waiting:0, activeStandard:0, activePremium:0, spares:1, vcpuInUse:2, idleReady:[{poolHostId:'f', readyAt: ago(90)}]}), NOW))
            .toEqual({target:1, provision:0, retire:[], fail:[]});
    });
    it.each([2, 4, 5, 10])('pending %i uses shared bounded spares and existing reservations', pending => {
        for (const instanceType of ['m6i.large','m6i.xlarge','m6i.2xlarge'] as const) {
            const key = {...c, instanceType};
            const target = Math.min({ 'm6i.large': 6, 'm6i.xlarge': 4, 'm6i.2xlarge': 2 }[instanceType], pending);
            expect(planPool(key, demand({pending}), NOW)).toMatchObject({target, provision:Math.min(4, target)});
            expect(planPool(key, demand({pending, spares:target}), NOW).provision).toBe(0);
        }
    });
    it.each(['us-east-1', 'eu-west-1'])('other region %s has zero target', region => {
        expect(planPool({ ...c, region }, demand({ opens15m: 100, activePremium: 100 }), NOW).target).toBe(0);
    });
    it.each(['c6i.xlarge', 't3.medium'])('unsupported class %s has zero target', instanceType => {
        expect(planPool({ ...c, instanceType } as PoolClass, demand({ opens15m: 100 }), NOW).target).toBe(0);
    });
    it('drains at most four excess ready hosts, newest first, strictly older than ten minutes', () => {
        const d = demand({ spares: 6, idleReady: [60, 31, 10, 30, 45, 0].map(n => ({ poolHostId: String(n), readyAt: ago(n) })) });
        const before = structuredClone(d);
        expect(planPool(c, d, NOW)).toEqual({ target: 1, provision: 0, retire: ['30', '31', '45', '60'], fail: [] });
        expect(d).toEqual(before);
    });
    it('never drains more than the excess', () => {
        expect(planPool(c, demand({ spares: 2, idleReady: [45, 60].map(n => ({ poolHostId: String(n), readyAt: ago(n) })) }), NOW).retire).toEqual(['45']);
    });
    it('keeps ready hosts at or below target and at the ten minute boundary', () => {
        for (const [spares, age] of [[1, 60], [0, 60], [3, 10]]) {
            expect(planPool(c, demand({ spares, idleReady: [{ poolHostId: 'r', readyAt: ago(age) }] }), NOW).retire).toEqual([]);
        }
    });
    it('kill switch immediately drains young ready hosts, newest first and at most four', () => {
        expect(planPool(c, demand({ killSwitch: true, spares: 5, idleReady: [2, 0, 1, 4, 3].map(n => ({ poolHostId: String(n), readyAt: ago(n) })) }), NOW))
            .toEqual({ target: 0, provision: 0, retire: ['0', '1', '2', '3'], fail: [] });
    });
    it('fails every boot strictly older than ten minutes separately from ready retirement', () => {
        expect(planPool(c, demand({ spares: 5, booting: [9, 10, 10.001, 11, 12].map(n => ({ poolHostId: String(n), createdAt: ago(n) })) }), NOW).fail)
            .toEqual(['10.001', '11', '12']);
    });
    // Round 6 (R2-4, live 10-30 01:18→01:29Z): an enrolled spare whose first readiness wait died
    // (pool_desktop_not_ready) is failed at six minutes, not ten, and readPoolDemand no longer counts it
    // as a spare, so its replacement provisions in the same pass.
    it('fails an enrolled boot that never became ready: six minutes from creation, its own readiness wait spent', () => {
        const dead = { poolHostId: 'dead', createdAt: ago(6.5), enrolledAt: ago(5.5) };
        // readPoolDemand reports the dead host outside `spares`; the one paid user's spare is missing.
        expect(planPool(c, demand({ spares: 0, vcpuInUse: 2, booting: [dead] }), NOW)).toEqual({ target: 1, provision: 1, retire: [], fail: ['dead'] });
        // Still inside a bound: younger than six minutes, enrolled under five minutes ago (its readiness wait plus a
        // retried ready POST), or never enrolled.
        for (const alive of [{ createdAt: ago(5.9), enrolledAt: ago(5.5) }, { createdAt: ago(9), enrolledAt: ago(4.9) }, { createdAt: ago(9.9) }]) {
            expect(planPool(c, demand({ spares: 1, vcpuInUse: 2, booting: [{ poolHostId: 'alive', ...alive }] }), NOW)).toEqual({ target: 1, provision: 0, retire: [], fail: [] });
        }
        // The provision budget and the region cap are unchanged: a full region launches nothing.
        expect(planPool(c, demand({ spares: 0, vcpuInUse: 10, regionVcpuCap: 10, booting: [dead] }), NOW)).toEqual({ target: 0, provision: 0, retire: [], fail: ['dead'] });
        expect(planPool(c, demand({ opens15m: 1000, activeStandard: 30, booting: [dead, { ...dead, poolHostId: 'dead2' }] }), NOW))
            .toMatchObject({ provision: 4, fail: ['dead', 'dead2'] });
    });
    it.each(['opens15m', 'activeStandard', 'activePremium', 'spares', 'vcpuInUse', 'regionVcpuCap'] as const)('rejects invalid %s', field => {
        for (const value of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, null, undefined]) {
            expect(() => planPool(c, demand({ [field]: value }), NOW)).toThrow('pool_count_invalid');
        }
    });
    it('rejects an invalid waiting count; absent means nobody', () => {
        for (const value of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() => planPool(c, demand({ waiting: value }), NOW)).toThrow('pool_count_invalid');
        }
        expect(planPool(c, demand({ waiting: undefined }), NOW).target).toBe(0);
    });
    it.each([
        [{ killSwitch: true, pending: 2, waiting: 2 }, 0, 'kill_switch'], [{ pending: 2, waiting: 2 }, 2, 'pending'],
        [{ waiting: 2, opens15m: 3 }, 1, 'presence'], [{ waiting: 0, opens15m: 3 }, 1, 'opens'],
        [{ waiting: 0, opens15m: 0 }, 1, 'floor'], [{ waiting: 0, opens15m: 0 }, 0, 'quiet'],
    ] as [Partial<PoolDemand>, number, string][])('reason %#', (patch, target, reason) => {
        expect(poolReason(demand(patch), target)).toBe(reason);
    });
    it.each([0, -1, NaN, Infinity])('rejects invalid measured boot time %s', bootMinutes => {
        expect(() => planPool(c, demand({ bootMinutes }), NOW)).toThrow('pool_boot_minutes_invalid');
    });
});

describe('P8 API boundaries and SQL guards (offline structural checks)', () => {
    it('burns only the bound unclaimed lease and releases its tenant binding for pool-retire', async () => {
        const { db, queries } = capture();
        await retireRefusedPoolLease(db, 'host', { computerId: 'computer', instanceId: 'i-pool' });
        expect(queries[0].params).toEqual(['host', 'i-pool', 'computer']);
        expect(queries[0].sql).toContain("SET state = 'retiring', leased_computer_id = NULL");
        expect(queries[0].sql).toContain("AND state = 'leased'");
        for (const column of ['claim_generation', 'claim_lease_epoch', 'claim_fence', 'claim_volume_serial'])
            expect(queries[0].sql).toContain(`${column} IS NULL`);
    });
    it('a lost refusal CAS aborts the placement recovery transaction', async () => {
        await expect(retireRefusedPoolLease(capture([]).db, 'host', { computerId: 'computer', instanceId: 'i-pool' }))
            .rejects.toThrow('pool_refusal_conflict');
    });
    it('maps production string timestamps, bigints and nulls to P8', async () => {
        const { db, queries } = capture();
        expect(await leasePoolHost(db, c, claim.computerId, 2, NOW)).toEqual({ poolHostId: 'host', poolGeneration: 1,
            ...c, instanceId: 'i-pool', state: 'ready', readyAt: NOW, enrolledAt: NOW, leasedComputerId: null,
            leasedAt: null, claimGeneration: null, claimLeaseEpoch: null, claimFence: null, claimVolumeSerial: null });
        expect(queries[0]!.params).toContain(NOW.toISOString());
        expect(queries[0]!.params.some(v => v instanceof Date)).toBe(false);
        expect(await readPoolClaim(capture({ rows: [{ ...raw, claim_generation: '3', claim_lease_epoch: '4',
            claim_fence: 'f', claim_volume_serial: 'v', leased_at: NOW, leased_computer_id: 'c' }] }).db, 'host', 'i-pool'))
            .toMatchObject({ claimGeneration: 3, claimLeaseEpoch: 4, claimFence: 'f', claimVolumeSerial: 'v', leasedAt: NOW, leasedComputerId: 'c' });
    });
    it.each([null, {}, { rows: {} }])('rejects invalid driver results %j', result => {
        return expect(readPoolClaim(capture(result).db, 'host', 'i')).rejects.toThrow('pool_result_invalid');
    });
    it.each([0, -1, Number.MAX_SAFE_INTEGER + 1])('rejects invalid generation %s', generation => {
        return expect(readPoolClaim(capture([{ ...raw, generation }]).db, 'host', 'i')).rejects.toThrow();
    });
    it('empty reads and lost lease return null; required CAS writes refuse', async () => {
        const { db } = capture([]);
        expect(await leasePoolHost(db, c, 'computer', 1, NOW)).toBeNull();
        expect(await readPoolClaim(db, 'host', 'i')).toBeNull();
        expect(await markPoolHost(db, 'host', ['ready'], 'retiring', NOW)).toBeNull();
        await expect(recordPoolEnrollment(db, 'host', 'i', NOW)).rejects.toThrow('pool_state_conflict');
        await expect(recordPoolReady(db, 'host', { editorOk: true }, NOW)).rejects.toThrow('pool_state_conflict');
        await expect(publishPoolClaim(db, 'host', claim, NOW)).rejects.toThrow('pool_state_conflict');
    });
    it.each([{ ...c, region: 'bad' }, { ...c, zoneId: '' }, { ...c, instanceType: 'c6i.xlarge' }])('rejects unsupported lease/demand class %j', async invalid => {
        const { db, queries } = capture();
        await expect(leasePoolHost(db, invalid as PoolClass, 'computer', 1, NOW)).rejects.toThrow('pool_class_invalid');
        await expect(readPoolDemand(db, invalid as PoolClass, NOW)).rejects.toThrow('pool_class_invalid');
        expect(queries).toEqual([]);
    });

    it.each([0, 3, undefined])('rejects invalid priority %s before SQL', async priority => {
        const { db, queries } = capture();
        await expect(leasePoolHost(db, c, 'computer', priority as 1, NOW)).rejects.toThrow('pool_priority_invalid');
        expect(queries).toEqual([]);
    });
    it('refuses unhealthy readiness, empty identity and incomplete claims before SQL', async () => {
        const { db, queries } = capture();
        await expect(recordPoolReady(db, 'h', { editorOk: false }, NOW)).rejects.toThrow('pool_editor_unhealthy');
        await expect(recordPoolEnrollment(db, 'h', '', NOW)).rejects.toThrow('pool_instance_invalid');
        for (const patch of [{ generation: 0 }, { leaseEpoch: 0 }, { fence: '' }, { volumeSerial: '' }])
            await expect(publishPoolClaim(db, 'h', { ...claim, ...patch }, NOW)).rejects.toThrow();
        expect(queries).toEqual([]);
    });
    it.each([['booting', 'failed'], ['booting', 'retiring'], ['ready', 'retiring'], ['leased', 'retiring'],
        ['failed', 'retiring'], ['retiring', 'retiring'], ['retiring', 'retired']] as [PoolHostState, PoolHostState][])('permits mark %s -> %s', async (from, to) => {
        const { db, queries } = capture();
        expect(await markPoolHost(db, 'h', [from], to, NOW)).not.toBeNull();
        expect(queries[0]!.params).toEqual([to, NOW.toISOString(), 'h', from]);
    });
    it('generic marks cannot enter ready/leased, resurrect, skip retirement or ignore expected state', async () => {
        const { db, queries } = capture();
        const states: PoolHostState[] = ['booting', 'ready', 'leased', 'retiring', 'retired', 'failed'];
        for (const to of ['booting', 'ready', 'leased'] as const) expect(await markPoolHost(db, 'h', states, to, NOW)).toBeNull();
        for (const to of states) expect(await markPoolHost(db, 'h', ['retired'], to, NOW)).toBeNull();
        expect(await markPoolHost(db, 'h', ['ready', 'leased'], 'retired', NOW)).toBeNull();
        expect(await markPoolHost(db, 'h', [], 'retiring', NOW)).toBeNull();
        expect(queries).toEqual([]);
        await markPoolHost(db, 'h', ['retired', 'ready'], 'retiring', NOW);
        expect(queries[0]!.params).toEqual(['retiring', NOW.toISOString(), 'h', 'ready']);
        expect(queries[0]!.sql).toContain('AND state IN (');
    });
    it('lease retains every clean-host predicate, zone, priority and SKIP LOCKED', async () => {
        const { db, queries } = capture(); await leasePoolHost(db, c, 'computer', 2, NOW);
        const query = queries[0]!;
        for (const fragment of ["state = 'ready'", "health = 'healthy'", 'instance_id IS NOT NULL', 'editor_ready_at IS NOT NULL',
            'editor_ready_at <=', 'ready_at IS NOT NULL', 'ready_at <=', "enrolled_at >", "interval '10 minutes'", 'enrolled_at <=',
            'generation > 0', 'generation <=', 'leased_computer_id IS NULL', 'leased_at IS NULL', 'leased_generation IS NULL', 'lease_token IS NULL',
            'region =', 'zone_id =', 'instance_type =', 'ORDER BY pool_priority DESC, ready_at DESC, id ASC', 'FOR UPDATE SKIP LOCKED LIMIT 1'])
            expect(query.sql).toContain(fragment);
        expect(query.sql).not.toContain('ready_at ASC');
        expect(query.sql).toMatch(/enrolled_at > \$\d+::timestamptz - interval '10 minutes'/);
        expect(query.sql).toMatch(/enrolled_at <= \$\d+::timestamptz/);
        // Incident da062ae8 (FIX-DESIGN §1a): a spare older than POOL_MAX_SPARE_AGE_HOURS is never leased.
        expect(query.sql).toMatch(/AND ready_at > \$10::timestamptz/);
        expect(query.params).toEqual(['computer', NOW.toISOString(), 2, NOW.toISOString(), c.region, c.zoneId, c.instanceType,
            NOW.toISOString(), NOW.toISOString(), new Date(NOW.getTime() - 4 * 3_600_000).toISOString(),
            NOW.toISOString(), NOW.toISOString(), Number.MAX_SAFE_INTEGER]);
    });
    it('the maximum spare age is a named four-hour constant', () => {
        expect(POOL_MAX_SPARE_AGE_HOURS).toBe(4);
        expect(POOL_MAX_SPARE_AGE_MS).toBe(4 * 60 * 60_000);
    });
    it('enrollment and ready writes keep identity, state, lease and freshness predicates', async () => {
        const { db, queries } = capture();
        await recordPoolEnrollment(db, 'h', 'i', NOW); await recordPoolReady(db, 'h', { editorOk: true }, NOW);
        for (const query of queries) for (const fragment of ["state IN ('booting', 'ready')", 'leased_computer_id IS NULL', 'leased_at IS NULL'])
            expect(query.sql).toContain(fragment);
        expect(queries[0]!.sql).toContain('(instance_id IS NULL OR instance_id =');
        expect(queries[1]!.sql).toMatch(/enrolled_at > \$\d+::timestamptz - interval '10 minutes'/);
        expect(queries[1]!.sql).toMatch(/enrolled_at <= \$\d+::timestamptz/);
        for (const fragment of ['instance_id IS NOT NULL', 'enrolled_at >', "interval '10 minutes'", 'enrolled_at <=',
            'ready_at = COALESCE(ready_at,', 'editor_ready_at = COALESCE(editor_ready_at,']) expect(queries[1]!.sql).toContain(fragment);
    });
    it('claim publication binds the holder and is immutable; claim reads bind identity and completeness', async () => {
        const { db, queries } = capture(); await publishPoolClaim(db, 'h', claim, NOW); await readPoolClaim(db, 'h', 'i');
        for (const fragment of ["state = 'leased'", 'leased_computer_id =', '((claim_generation IS NULL AND claim_lease_epoch IS NULL AND claim_fence IS NULL AND claim_volume_serial IS NULL) OR (claim_generation =',
            'AND claim_lease_epoch =', 'AND claim_fence =', 'AND claim_volume_serial =']) expect(queries[0]!.sql).toContain(fragment);
        for (const fragment of ['instance_id =', "state = 'leased'", 'leased_computer_id IS NOT NULL', 'claim_generation IS NOT NULL',
            'claim_lease_epoch IS NOT NULL', 'claim_fence IS NOT NULL', 'claim_volume_serial IS NOT NULL']) expect(queries[1]!.sql).toContain(fragment);
    });
});

describe('readPoolDemand', () => {
    afterEach(() => { vi.unstubAllEnvs(); resetPoolPresenceForTests(); });
    const aggregate = { opens: '7', standard: '25', premium: '3', boot_minutes: '4.5', spares: '2', vcpu: '8',
        idle_ready: [{ poolHostId: 'r', readyAt: NOW.toISOString() }], booting: [{ poolHostId: 'b', createdAt: NOW.toISOString() }] };
    it('maps the single snapshot and uses existing regional cap units and exact kill switch', async () => {
        vi.stubEnv('AWS_REGIONS', 'ap-south-1'); vi.stubEnv('EZIL_AWS_MAX_RUNNING_AP_SOUTH_1', '5');
        for (const kill of ['1', '0', 'true', undefined]) {
            vi.stubEnv('EZIL_AWS_KILL_SWITCH', kill);
            expect(await readPoolDemand(capture([aggregate]).db, c, NOW)).toEqual({ waiting: 0, ready: 0, pending: 0, opens15m: 7, activeStandard: 25, activePremium: 3,
                bootMinutes: 4.5, spares: 2, vcpuInUse: 8, regionVcpuCap: 10, killSwitch: kill === '1',
                idleReady: [{ poolHostId: 'r', readyAt: NOW }], booting: [{ poolHostId: 'b', createdAt: NOW }], demandVcpu: 0, earmarked: [] });
        }
    });
    it('unknown measurements stay null and missing/unconfigured/invalid region capacity is zero', async () => {
        vi.stubEnv('AWS_REGIONS', 'us-east-1'); vi.stubEnv('EZIL_AWS_MAX_RUNNING_US_EAST_1', '5');
        expect(await readPoolDemand(capture([{ ...aggregate, boot_minutes: null }]).db, c, NOW)).toMatchObject({ bootMinutes: null, regionVcpuCap: 0 });
        vi.stubEnv('AWS_REGIONS', 'ap-south-1'); vi.stubEnv('EZIL_AWS_MAX_RUNNING_AP_SOUTH_1', 'bad');
        expect((await readPoolDemand(capture([aggregate]).db, c, NOW)).regionVcpuCap).toBe(0);
    });
    it('refuses missing snapshot', () => expect(readPoolDemand(capture([]).db, c, NOW)).rejects.toThrow('pool_demand_missing'));
    it('R2-4: a stalled enrolled boot is not a spare, by the same six/five-minute cutoffs planPool fails it with', async () => {
        const { db, queries } = capture([{ ...aggregate, booting: [{ poolHostId: 'b', createdAt: ago(7).toISOString(), enrolledAt: ago(5.5).toISOString() },
            { poolHostId: 'n', createdAt: ago(1).toISOString(), enrolledAt: null }] }]);
        const d = await readPoolDemand(db, c, NOW);
        expect(d.booting).toEqual([{ poolHostId: 'b', createdAt: ago(7), enrolledAt: ago(5.5) }, { poolHostId: 'n', createdAt: ago(1) }]);
        expect(planPool(c, d, NOW).fail).toEqual(['b']);
        const { sql: text, params } = queries[0]!;
        const spares = text.slice(text.indexOf("(state = 'booting' AND NOT"), text.indexOf(' AS spares'));
        expect(spares).toMatch(/^\(state = 'booting' AND NOT \(enrolled_at IS NOT NULL AND created_at < \$\d+::timestamptz AND enrolled_at < \$\d+::timestamptz\)\) OR/);
        const cutoffs = [...spares.matchAll(/\$(\d+)::timestamptz AND enrolled_at < \$(\d+)/g)][0]!.slice(1).map(n => params[Number(n) - 1]);
        expect(cutoffs).toEqual([ago(6).toISOString(), ago(5).toISOString()]);
        expect(text).toContain("json_build_object('poolHostId', id, 'createdAt', created_at, 'enrolledAt', enrolled_at)");
    });
    it('da062ae8: a spare past the maximum age is neither a ready spare nor leasable, and planPool retires it as unusable', async () => {
        const { db, queries } = capture([{ ...aggregate, idle_ready: [{ poolHostId: 'old', readyAt: ago(5 * 60).toISOString(), obsolete: false, unusable: true }] }]);
        const d = await readPoolDemand(db, c, NOW);
        expect(d.idleReady).toEqual([{ poolHostId: 'old', readyAt: ago(5 * 60), unusable: true }]);
        // The same bound cutoff gates every usableReady use: spares, ready and the idle list's `unusable` flag.
        const { sql: text, params } = queries[0]!;
        const cutoffs = [...text.matchAll(/AND ready_at > \$(\d+)::timestamptz/g)].map(m => params[Number(m[1]) - 1]);
        expect(cutoffs).toEqual(Array(3).fill(ago(4 * 60).toISOString()));
        const room = { regionVcpuCap: 40, vcpuInUse: 0 };
        expect(planPool(c, { ...d, ...room, spares: 0, ready: 0 }, NOW)).toMatchObject({ retire: ['old'], provision: 3 });
        // Positive control: a spare inside the age is not retired when the class still needs it.
        expect(planPool(c, { ...d, ...room, spares: 1, ready: 1, idleReady: [{ poolHostId: 'young', readyAt: ago(60) }] }, NOW).retire).toEqual([]);
    });
    it('queries authoritative tables and guarded demand windows without counting polls or duplicate joins', async () => {
        const { db, queries } = capture([aggregate]); await readPoolDemand(db, c, NOW);
        expect(queries).toHaveLength(1);
        for (const fragment of ['public.ezil_billing_compute_epochs', 'public.ezil_billing_subscriptions', 'public.ezil_computer_placements',
            'public.ezil_compute_pool_hosts', 'DISTINCT ON (s.user_id)', "s.status IN ('active', 'trialing')", 's.covers', 'funding.amount > 0', 'current_period_start <=', 'current_period_end >',
            'current_period_end DESC', "state NOT IN ('RETIRED', 'PURGE_ELIGIBLE')", "provider = 'aws-ec2'", 'region =', 'zone_id =', 'instance_type =',
            'e.size =', 'count(DISTINCT e.id)', 's.user_id = e.user_id', 'p.owner_user_id = e.user_id',
            "s.sku IN ('standard_monthly_v3', 'premium_monthly_v3')", 'e.ready_at >', 'e.ready_at <=', "interval '15 minutes'",
            "s.sku = 'standard_monthly_v3'", "sku = 'premium_monthly_v3'", 'p.owner_user_id = s.user_id',
            'percentile_cont(0.9)', "interval '24 hours'", 'ready_at <=', 'ready_at > created_at', "(state = 'booting' AND NOT",
            'OR region IS NULL', "h.state <> 'retired'", 'NOT EXISTS (SELECT 1 FROM live_placements', 'p.instance_id = h.instance_id',
            'p.computer_id = h.leased_computer_id AND p.instance_id IS NULL', "state = 'ready' AND leased_at IS NULL AND leased_computer_id IS NULL AND ready_at IS NOT NULL",
            "state = 'booting'", 'ELSE 8 END']) expect(queries[0]!.sql).toContain(fragment);
        expect(queries[0]!.params.some(v => v instanceof Date)).toBe(false);
    });
});

describe('readPoolDemand presence (elastic pool)', () => {
    afterEach(() => resetPoolPresenceForTests());
    const aggregate = { opens: '0', standard: '3', premium: '0', boot_minutes: null, spares: '0', vcpu: '0', waiting: '2', idle_ready: [], booting: [] };
    it('without migration 0043 the class sees nobody waiting and the query never names the table', async () => {
        const { db, queries } = capture([aggregate], false);
        expect((await readPoolDemand(db, c, NOW)).waiting).toBe(2);
        expect(queries[0]!.sql).toContain('0 AS waiting');
        expect(queries[0]!.sql).not.toContain('ezil_compute_presence');
    });
    it('counts eligible class users seen in the last ten minutes with no running computer', async () => {
        const { db, queries } = capture([aggregate], true);
        expect((await readPoolDemand(db, c, NOW)).waiting).toBe(2);
        const { sql: text, params } = queries[0]!;
        for (const fragment of ['FROM subscribers s JOIN public.ezil_compute_presence presence ON presence.user_id = s.user_id',
            'presence.seen_at > $', 'NOT EXISTS (SELECT 1 FROM live_placements p WHERE p.owner_user_id = s.user_id)', ' AS waiting']) expect(text).toContain(fragment);
        const cutoff = text.match(/presence\.seen_at > \$(\d+)::timestamptz/)!;
        expect(params[Number(cutoff[1]) - 1]).toBe(ago(10).toISOString());
    });
});

describe('readPoolReadinessDiagnostics', () => {
    it('lists slow enrolled and unenrolled hosts with health using only a class-scoped read', async () => {
        const { db, queries } = capture([
            { ...raw, id: 'enrolled', created_at: ago(6), enrolled_at: ago(5), health: 'unknown' },
            { ...raw, id: 'unenrolled', instance_id: null, created_at: ago(7), enrolled_at: null, health: 'unhealthy' },
        ]);
        expect(await readPoolReadinessDiagnostics(db, c, NOW)).toEqual([
            { poolHostId: 'enrolled', instanceId: 'i-pool', createdAt: ago(6).toISOString(), enrolledAt: ago(5).toISOString(), health: 'unknown' },
            { poolHostId: 'unenrolled', instanceId: null, createdAt: ago(7).toISOString(), enrolledAt: null, health: 'unhealthy' },
        ]);
        expect(queries).toHaveLength(1);
        expect(queries[0].sql).toMatch(/^SELECT id, instance_id, created_at, enrolled_at, health FROM/);
        expect(queries[0].sql).toContain("AND state = 'booting' AND ready_at IS NULL");
        expect(queries[0].sql).toMatch(/created_at < \$4::timestamptz - interval '5 minutes'/);
        expect(queries[0].sql).toContain('WHERE region = $1 AND zone_id = $2 AND instance_type = $3');
        expect(queries[0].params).toEqual([c.region, c.zoneId, c.instanceType, NOW.toISOString()]);
    });
    it('returns no warning for an empty slow-host query', async () => {
        expect(await readPoolReadinessDiagnostics(capture([]).db, c, NOW)).toEqual([]);
    });
});
