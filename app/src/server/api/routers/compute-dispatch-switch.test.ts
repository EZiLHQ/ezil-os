/**
 * Round 3 (contract v3 D5): `computer.switchConfiguration` / `restartComputer` drivers.
 * Real placement reads (fake Postgres running placement.ts SQL), a scripted lifecycle provider that
 * moves the placement exactly like the stop and replace paths do, an in-memory twin of the
 * advisory `ezil_computers.metadata` store (its SQL is proven in progress.pg.test.ts) and fake billing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SizeCode } from '@/server/billing/v2/contract';

const h = vi.hoisted(() => ({
    owned: true,
    metadata: {} as { transition?: unknown; opening?: unknown },
    writes: 0,
    plan: { sku: 'premium_monthly_v3', status: 'active', offer: { machineChoice: ['std-2', 'cmp-4', 'cmp-8'] } } as Record<string, unknown>,
    entitlement: { source: 'billing_v2', status: 'active', provider: 'aws', paymentIssue: false, planId: 'premium_monthly_v3' } as Record<string, unknown>,
    preference: 'std-2' as string | null,
    gate: { allowed: true } as { allowed: boolean; reason?: string },
}));

vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/env', () => ({ env: {} }));
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => { throw new Error('tests inject billing'); } }));
vi.mock('@/server/billing/v3/catalog', () => ({ planFromSubscriptions: () => h.plan }));
vi.mock('@/server/billing/v2/compute-access', () => ({
    billingV2EntitlementReader: () => ({ read: async () => ({ ...h.entitlement, size: h.preference }) }),
    gateComputerStart: async () => h.gate,
}));
vi.mock('@/server/lib/compute/progress', async original => {
    const real = await original<typeof import('@/server/lib/compute/progress')>();
    const IN_FLIGHT = ['requested', 'stopping', 'waking'];
    return {
        ...real,
        readComputerMeta: async (_db: unknown, computer: { computerId: string; userId: string }) => {
            await Promise.resolve();
            if (!h.owned) return null;
            return { transition: real.parseTransition(h.metadata.transition, computer), opening: real.parseOpening(h.metadata.opening),
                rawTransition: h.metadata.transition ?? null, rawOpening: h.metadata.opening ?? null };
        },
        // Same guard as the SQL: null = nothing in flight (or stale); else the exact stored id and phase.
        writeTransition: async (_db: unknown, _c: unknown, expected: { transitionId: string; phase: string } | null, next: { requestedAt: string }) => {
            await Promise.resolve();
            const stored = h.metadata.transition as { transitionId?: string; phase?: string; requestedAt?: string } | undefined;
            const ok = expected === null
                ? !stored || !IN_FLIGHT.includes(stored.phase ?? '') || (stored.requestedAt ?? '') < new Date(Date.parse(next.requestedAt) - real.TRANSITION_MAX_AGE_MS).toISOString()
                : stored?.transitionId === expected.transitionId && stored?.phase === expected.phase;
            if (ok) { h.metadata.transition = structuredClone(next); h.writes++; }
            return ok;
        },
    };
});

import { createFakePlacementDb, placementRow } from '@/server/lib/compute/fake-placement-db.test-support';
import { parseTransition, readComputerMeta, resolveTransition, transitionView, type ComputerTransition } from '@/server/lib/compute/progress';
import { readPlacement } from '@/server/lib/compute/placement';
import { POOL_RELEASE_RECOVERY_PREFIX, releaseHealOf } from '@/server/lib/compute/release-heal';
import type { ComputeProvider } from '@/server/lib/compute/provider';
import type { BillingDeps } from '@/server/billing/ports';
import {
    hostLostRequestId, hostReplacementAnswer, replaceLostAwsHost, restartWholeComputer, stopCooldownAnswer, switchComputerConfiguration,
    type TransitionDeps, type RouteOptions,
} from './compute-dispatch';
import { PgDialect } from 'drizzle-orm/pg-core';

const U = '11111111-1111-4111-8111-111111111111';
const C = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
const computer = { userId: U, computerId: C };
const env = { EZIL_AWS_COMPUTERS_ENABLED: '1', EZIL_COMPUTE_PLACEMENT_READS: '1' };
const TYPE: Record<string, string> = { 'std-2': 'm6i.large', 'cmp-4': 'm6i.xlarge', 'cmp-8': 'm6i.2xlarge' };

const JOB = '33333333-3333-4333-8333-333333333333';
const REPLAY_JOB = '44444444-4444-4444-8444-444444444444';
/** Round 5 D2: what each status look (its receipt + reconcilePoolReleaseRecovery pass) does to a release that failed once. */
type ReleaseScript = 'release_flake' | 'release_heal_fail' | 'release_stuck';
const RELEASE_SCRIPTS: Record<ReleaseScript, Record<string, Record<string, unknown>>> = {
    release_flake: {
        // aws-receipts.ts:340-345: the FAILED release execution → UNCONFIRMED failed:*, job and digest kept, enrollment cleared.
        DRAINING: { state: 'UNCONFIRMED', last_error: 'failed:LifecycleUnconfirmed', lifecycle_job_id: JOB, lifecycle_digest: 'd'.repeat(64),
            enroll_nonce_hash: null, enroll_consumed_hash: null, enroll_expires_at: null },
        // The recovery reserves RECOVERING with the replay intent, then settles STOPPED/pool_released.
        UNCONFIRMED: { state: 'RECOVERING', lifecycle_job_id: REPLAY_JOB, last_error: POOL_RELEASE_RECOVERY_PREFIX
            + JSON.stringify({ intent: { operation: 'release', jobId: REPLAY_JOB }, sourceJobId: JOB, stoppedAt: null, error: null }) },
        RECOVERING: { state: 'STOPPED', last_error: 'pool_released', lifecycle_job_id: null, lifecycle_digest: null, lease_until: null },
    },
    release_heal_fail: {
        DRAINING: { state: 'UNCONFIRMED', last_error: 'failed:LifecycleUnconfirmed', lifecycle_job_id: JOB, lifecycle_digest: 'd'.repeat(64) },
        // The replay ran and failed on this lifecycle version: aws-pool-release-recovery.ts keeps the saved intent (terminal).
        UNCONFIRMED: { lifecycle_job_id: REPLAY_JOB, last_error: POOL_RELEASE_RECOVERY_PREFIX + JSON.stringify({ intent: { operation: 'release', jobId: REPLAY_JOB },
            sourceJobId: JOB, stoppedAt: null, error: 'recovery_retry_awaits_new_deployment' }) },
    },
    // The recovery never advances past UNCONFIRMED (e.g. the terminated host is still shutting-down).
    release_stuck: {
        DRAINING: { state: 'UNCONFIRMED', last_error: 'failed:LifecycleUnconfirmed', lifecycle_job_id: JOB, lifecycle_digest: 'd'.repeat(64) },
    },
};

/** Per-look scripts for heals whose row shapes repeat a state (UNCONFIRMED → UNCONFIRMED), applied one per status look. */
type ReleaseSteps = 'release_flake_moving';
const RELEASE_STEPS: Record<ReleaseSteps, Record<string, unknown>[]> = {
    release_flake_moving: [
        RELEASE_SCRIPTS.release_flake.DRAINING!,
        // The first recovery pass finds the host still stopping: `fail('instance_identity')`, no intent, job and digest kept.
        { last_error: POOL_RELEASE_RECOVERY_PREFIX + JSON.stringify({ error: 'instance_identity' }) },
        RELEASE_SCRIPTS.release_flake.UNCONFIRMED!,
        RELEASE_SCRIPTS.release_flake.RECOVERING!,
    ],
};

function harness(row: Record<string, unknown> = {}, script: { ensure?: 'ok' | 'capacity' | 'stuck' | 'unconfirmed' | 'warm'; stop?: 'ok' | 'never' | ReleaseScript | ReleaseSteps } = {}) {
    const prepared = new Set<number>();
    const fake = createFakePlacementDb({ placements: [placementRow({
        computer_id: C, owner_user_id: U, state: 'RUNNING', generation: 3, lease_epoch: 7, region: 'ap-south-1', zone_id: 'aps1-az1',
        instance_id: 'i-1', instance_type: 'm6i.large', volume_id: 'vol-1', fence_token: 'fe0fe0fe-fe0f-4e0f-8e0f-e0fe0fe0fe0f', ...row,
    })] });
    const p = () => fake.placements[0]!;
    let clock = Date.parse('2026-10-28T10:00:00.000Z');
    const calls = { stop: 0, ensure: 0, leases: 0, status: 0, leasedSizes: [] as string[], stopReasons: [] as unknown[], ensureOpts: [] as Record<string, unknown>[] };
    /** Per status look: the resolved transition reason and the stored size preference at that moment. */
    const observed = { reasons: [] as (string | null)[], preferences: [] as (string | null)[] };
    const provider = (options: RouteOptions): ComputeProvider => ({
        kind: 'aws-ec2',
        async stop(_ctx, _c, reason) {
            calls.stop++; calls.stopReasons.push(reason);
            if (p().state === 'STOPPED') return { ok: true, terminated: false, outcome: 'already_stopped' };
            if (p().state !== 'RUNNING') return { ok: false, terminated: false, outcome: `placement_${String(p().state).toLowerCase()}` };
            p().state = 'DRAINING';
            return { ok: false, terminated: false, outcome: 'stopping' };
        },
        async status() {
            calls.status++;
            const released = script.stop && script.stop in RELEASE_SCRIPTS ? RELEASE_SCRIPTS[script.stop as ReleaseScript] : null;
            const steps = script.stop && script.stop in RELEASE_STEPS ? RELEASE_STEPS[script.stop as ReleaseSteps] : null;
            const next: Record<string, string> = script.stop === 'never' || released || steps ? {} : { DRAINING: 'STOPPING', STOPPING: 'STOPPED' };
            Object.assign(next, { LEASED: 'STARTING', STARTING: 'MOUNTING', MOUNTING: 'RUNNING' });
            const step = steps && ['DRAINING', 'UNCONFIRMED', 'RECOVERING'].includes(String(p().state)) ? steps.shift() : undefined;
            if (step) Object.assign(p(), step);
            else if (released?.[p().state as string]) Object.assign(p(), released[p().state as string]);
            else if (next[p().state as string]) p().state = next[p().state as string];
            // Like aws-ec2 `status`: the placement-only heal state, present only when there is one.
            const record = (await readPlacement(fake.db, C, U)).record;
            const heal = releaseHealOf(record);
            const t = parseTransition(h.metadata.transition, computer);
            if (t) observed.reasons.push(resolveTransition(t, record, new Date(clock)).reason);
            observed.preferences.push(h.preference);
            return { ok: !['UNCONFIRMED', 'RECOVERING'].includes(String(p().state)), placementState: p().state, ...(heal ? { releaseHeal: heal } : {}) } as never;
        },
        async ensure(_ctx, _c, opts) {
            calls.ensure++; calls.ensureOpts.push({ ...opts });
            // Like aws-ec2 `ensure`: an in-flight placement first applies its lifecycle receipt.
            if (p().state !== 'STOPPED') {
                const next: Record<string, string> = { LEASED: 'STARTING', STARTING: 'MOUNTING', MOUNTING: 'RUNNING' };
                // A pending warm adopt reaches session-ready only after the preview exchange.
                if (p().state === 'MOUNTING' && p().last_error === 'pool_session_pending' && !prepared.has(Number(p().lease_epoch))) return { ok: false, error: 'computer_starting', errorCode: 'computer_starting', retryable: true };
                if (next[p().state as string]) p().state = next[p().state as string];
                return { ok: false, error: 'computer_starting', errorCode: 'computer_starting', retryable: true };
            }
            if (script.ensure === 'capacity') return { ok: false, error: 'max_running', errorCode: 'capacity_unavailable', retryable: false };
            if (script.ensure === 'stuck') return { ok: false, error: 'computer_starting', errorCode: 'computer_starting', retryable: true };
            // The replace path: one lease CAS moves generation and epoch by one, with a new fence, onto the entitled size.
            const size = String((await (options.entitlements!).read(U))?.size);
            calls.leases++; calls.leasedSizes.push(size);
            Object.assign(p(), { state: script.ensure === 'unconfirmed' ? 'UNCONFIRMED' : script.ensure === 'warm' ? 'MOUNTING' : 'LEASED', generation: Number(p().generation) + 1,
                lease_epoch: Number(p().lease_epoch) + 1, instance_type: TYPE[size], instance_id: null, fence_token: `fence-${calls.leases}`,
                last_error: script.ensure === 'unconfirmed' ? 'capacity:region' : script.ensure === 'warm' ? 'pool_session_pending' : null });
            return { ok: false, error: 'computer_starting', errorCode: 'computer_starting', retryable: true };
        },
        activity: async () => ({ ok: true }), restart: async () => ({ ok: true }), terminate: async () => ({ ok: true, terminated: true }),
    });
    const scheduled: (() => Promise<void>)[] = [];
    const store = {
        sizePreference: vi.fn(async () => h.preference as SizeCode | null),
        setSizePreference: vi.fn(async (_u: string, size: SizeCode) => { h.preference = size; }),
        subscriptionsFor: async () => [], userCreatedAt: async () => null,
    };
    const billing = { store, now: () => new Date(clock), config: {} } as unknown as BillingDeps;
    const preflight = vi.fn(async () => ({ ok: true as const, wait: false }));
    const preparePool = vi.fn(async () => { prepared.add(Number(p().lease_epoch)); });
    const migration = vi.fn(async (): Promise<{ state: string } | null> => null);
    const deps: TransitionDeps = {
        env, billing: () => billing, now: () => new Date(clock), preflight, preparePool, migration,
        schedule: work => { scheduled.push(work); },
        sleep: async ms => { clock += ms; },
        stop: { pollMs: 5_000 }, wake: { pollMs: 5_000 },
        routeComputer: async (_db, _c, options) => {
            const reader = options.entitlements ?? { read: async () => ({ ...h.entitlement, size: h.preference }) as never };
            return { kind: 'aws-ec2', instanceType: String(p().instance_type), provider: provider({ ...options, entitlements: reader }) };
        },
    };
    const run = async () => { while (scheduled.length) await scheduled.shift()!(); };
    const stored = () => h.metadata.transition as ComputerTransition | undefined;
    return { fake, p, calls, observed, deps, run, store, preflight, preparePool, migration, stored, tick: (ms: number) => { clock += ms; }, now: () => new Date(clock) };
}

beforeEach(() => {
    h.owned = true; h.metadata = {}; h.writes = 0; h.preference = 'std-2'; h.gate = { allowed: true };
    h.plan = { sku: 'premium_monthly_v3', status: 'active', offer: { machineChoice: ['std-2', 'cmp-4', 'cmp-8'] } };
    h.entitlement = { source: 'billing_v2', status: 'active', provider: 'aws', paymentIssue: false, planId: 'premium_monthly_v3' };
    vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('switchConfiguration: RUNNING applies now (stop, then wake on the target), never a silent no-op', () => {
    it('RUNNING 2 vCPU → 8 vCPU: one transition, one stop, one replace on the target size, then done', async () => {
        const s = harness();
        const out = await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps);
        expect(out).toEqual({ ok: true, effective: 'switching', current: 'std-2', target: 'cmp-8', transitionId: s.stored()!.transitionId });
        expect(s.stored()).toMatchObject({ phase: 'requested', current: 'std-2', target: 'cmp-8', fromGeneration: 3, fromLeaseEpoch: 7 });
        expect(h.preference).toBe('cmp-8');
        expect(s.calls.stop).toBe(0); // the stop runs after the answer
        await s.run();
        expect(s.calls).toMatchObject({ stop: 1, leases: 1, leasedSizes: ['cmp-8'] });
        expect(s.p()).toMatchObject({ state: 'RUNNING', instance_type: 'm6i.2xlarge', generation: 4, lease_epoch: 8, fence_token: 'fence-1' });
        expect(s.stored()).toMatchObject({ phase: 'done', reason: null });
        expect(s.stored()!.stoppingAt && s.stored()!.wakingAt && s.stored()!.endedAt).toBeTruthy();
        expect(h.preference).toBe('cmp-8');
    });

    it('a warm adopt with no browser open: the driver runs the pool-session exchange once, then it is done', async () => {
        const s = harness({}, { ensure: 'warm' });
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        await s.run();
        expect(s.preparePool).toHaveBeenCalledTimes(1);
        expect(s.stored()).toMatchObject({ phase: 'done' });
        expect(s.p()).toMatchObject({ state: 'RUNNING', instance_type: 'm6i.xlarge', lease_epoch: 8 });
    });

    it('an unreadable or active provider migration is computer_busy, never a stop', async () => {
        const s = harness();
        s.migration.mockRejectedValueOnce(new Error('down'));
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'computer_busy' });
        s.migration.mockResolvedValueOnce({ state: 'exported' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'computer_busy' });
        await s.run();
        expect(s.calls.stop).toBe(0);
        expect(s.store.setSizePreference).not.toHaveBeenCalled();
    });

    it('a preflight capacity refusal (8 vCPU near the cap) answers before any stop: still RUNNING, nothing written', async () => {
        const s = harness();
        s.preflight.mockResolvedValueOnce({ ok: false, reason: 'region_capacity' } as never);
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps))
            .toEqual({ ok: false, reason: 'capacity_unavailable' });
        expect(s.preflight).toHaveBeenCalledWith(s.fake.db, expect.objectContaining({ state: 'RUNNING', instanceType: 'm6i.large' }), 'm6i.2xlarge', env, expect.any(Date));
        await s.run();
        expect(s.calls).toMatchObject({ stop: 0, ensure: 0 });
        expect(s.p()).toMatchObject({ state: 'RUNNING', instance_type: 'm6i.large', generation: 3 });
        expect(s.stored()).toBeUndefined();
        expect(s.store.setSizePreference).not.toHaveBeenCalled();
    });

    it('a monthly-cap preflight refusal is aws_monthly_cap (D11), not capacity', async () => {
        const s = harness();
        s.preflight.mockResolvedValueOnce({ ok: false, reason: 'user_hours_cap' } as never);
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'aws_monthly_cap' });
    });

    it('the same requestId twice, and two concurrent tabs, are ONE transition and ONE host', async () => {
        const s = harness();
        const [a, b] = await Promise.all([
            switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps),
            switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000002' }, s.deps),
        ]);
        const again = await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        expect(a).toMatchObject({ ok: true, effective: 'switching' });
        expect(b).toEqual(a);
        expect(again).toEqual(a);
        expect(h.writes).toBe(1);
        await s.run();
        expect(s.calls).toMatchObject({ stop: 1, leases: 1 });
        expect(s.p()).toMatchObject({ generation: 4, lease_epoch: 8, instance_type: 'm6i.xlarge' });
    });

    it('a different target while one is in flight is switch_in_progress', async () => {
        const s = harness();
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000002' }, s.deps)).toEqual({ ok: false, reason: 'switch_in_progress' });
        expect(h.preference).toBe('cmp-4');
    });

    it('a retried requestId with a different size answers its own transition; a new request with that size is switch_in_progress', async () => {
        const s = harness();
        const first = await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        expect(first).toMatchObject({ ok: true, effective: 'switching', target: 'cmp-4' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps)).toEqual(first);
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000002' }, s.deps)).toEqual({ ok: false, reason: 'switch_in_progress' });
        expect(h.writes).toBe(1);
        expect(h.preference).toBe('cmp-4');
        expect(s.stored()).toMatchObject({ requestId: 'click-000001', target: 'cmp-4' });
    });

    it.each([['capacity', 'capacity_unavailable'], ['unconfirmed', 'capacity_unavailable'], ['stuck', 'wake_timeout']] as const)(
        'a failed wake (%s) ends failed with %s, reverts the preference and offers the revert', async (ensure, reason) => {
            const s = harness({}, { ensure });
            await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps);
            await s.run();
            expect(s.stored()).toMatchObject({ phase: 'failed', reason });
            expect(h.preference).toBe('std-2');
            expect(transitionView(s.stored()!, resolveTransition(s.stored()!, null, s.now())).revertAvailable).toBe(true);
            // "Back to 2 vCPU" is a normal switch to `current`: with the computer down it is the next start.
            const back = await switchComputerConfiguration(s.fake.db, computer, { size: 'std-2', requestId: 'click-000002' }, s.deps);
            expect(back).toMatchObject({ ok: true, target: 'std-2' });
        });

    it('a stop that is never confirmed fails as stop_timeout and reverts', async () => {
        const s = harness({}, { stop: 'never' });
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        await s.run();
        expect(s.stored()).toMatchObject({ phase: 'failed', reason: 'stop_timeout' });
        expect(s.calls.leases).toBe(0);
        expect(h.preference).toBe('std-2');
    });

    it('a billing refusal at wake time fails with that reason', async () => {
        const s = harness();
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        h.gate = { allowed: false, reason: 'fair_use_paused' };
        await s.run();
        expect(s.stored()).toMatchObject({ phase: 'failed', reason: 'billing_fair_use_paused' });
        expect(h.preference).toBe('std-2');
    });

    it('a driver that died is settled by the next call: past its budget it fails, reverts, and a new switch may start', async () => {
        const s = harness();
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps);
        // The scheduled driver never runs. The stop budget passes with the computer still RUNNING.
        s.tick(240_000);
        expect(resolveTransition(s.stored()!, null, s.now()).phase).toBe('failed');
        const next = await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000002' }, s.deps);
        expect(next).toMatchObject({ ok: true, effective: 'switching', target: 'cmp-4' });
        expect(h.preference).toBe('cmp-4');
    });
});

describe('round 5 D2: a release that fails and heals during a switch (release_flake)', () => {
    it('release FAILED → RECOVERING → STOPPED/pool_released → adopt → done; reasons stop_healing then null; preference intact', async () => {
        const s = harness({}, { stop: 'release_flake' });
        const out = await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        expect(out).toMatchObject({ ok: true, effective: 'switching', current: 'std-2', target: 'cmp-4' });
        await s.run();
        expect(s.observed.reasons).toEqual(['stop_healing', 'stop_healing', null]);
        expect(s.observed.preferences).toEqual(['cmp-4', 'cmp-4', 'cmp-4']);
        expect(s.calls).toMatchObject({ stop: 1, leases: 1, leasedSizes: ['cmp-4'] });
        expect(s.p()).toMatchObject({ state: 'RUNNING', instance_type: 'm6i.xlarge', generation: 4, lease_epoch: 8 });
        expect(s.stored()).toMatchObject({ phase: 'done', reason: null });
        expect(h.preference).toBe('cmp-4');
        expect(s.store.setSizePreference).toHaveBeenCalledTimes(1); // the switch's own write; never a revert
    });
    it('the first recovery pass finds the host still moving (intent-less instance_identity): still healing, then done on the target', async () => {
        const s = harness({}, { stop: 'release_flake_moving' });
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        await s.run();
        expect(s.observed.reasons).toEqual(['stop_healing', 'stop_healing', 'stop_healing', null]);
        expect(s.observed.preferences).toEqual(['cmp-4', 'cmp-4', 'cmp-4', 'cmp-4']);
        expect(s.calls).toMatchObject({ stop: 1, leases: 1, leasedSizes: ['cmp-4'] });
        expect(s.stored()).toMatchObject({ phase: 'done', reason: null });
        expect(h.preference).toBe('cmp-4');
        expect(s.store.setSizePreference).toHaveBeenCalledTimes(1); // never reverted mid-heal
    });
    it('a restart inherits it: heal, then the same size again', async () => {
        const s = harness({}, { stop: 'release_flake' });
        await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps);
        await s.run();
        expect(s.observed.reasons).toEqual(['stop_healing', 'stop_healing', null]);
        expect(s.stored()).toMatchObject({ kind: 'restart', phase: 'done', reason: null });
        expect(s.calls.leasedSizes).toEqual(['std-2']);
    });
    it('while healing, the same request answers switching, the transition is not ended and the preference is not reverted (settleStored)', async () => {
        const s = harness({}, { stop: 'release_flake' });
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        // The driver died after the stop began; the release then failed (the 09:36:33Z row).
        Object.assign(h.metadata.transition as object, { phase: 'stopping', stoppingAt: s.now().toISOString() });
        Object.assign(s.p(), RELEASE_SCRIPTS.release_flake.DRAINING);
        s.tick(25_000);
        const again = await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        expect(again).toMatchObject({ ok: true, effective: 'switching', target: 'cmp-4' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000002' }, s.deps)).toEqual({ ok: false, reason: 'switch_in_progress' });
        expect(s.stored()).toMatchObject({ phase: 'stopping', reason: null, endedAt: null });
        expect(h.preference).toBe('cmp-4');
        expect(resolveTransition(s.stored()!, (await readPlacement(s.fake.db, C, U)).record, s.now())).toEqual({ phase: 'stopping', reason: 'stop_healing' });
        // Past the existing 230 s stop bound with no heal: release_heal_timeout (non-retryable; the failed switch reverts as before).
        s.tick(210_000);
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        expect(s.stored()).toMatchObject({ phase: 'failed', reason: 'release_heal_timeout' });
    });
    it('a heal that fails ends the switch as release_heal_failed (not stop_placement_unconfirmed); no wake', async () => {
        const s = harness({}, { stop: 'release_heal_fail' });
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        await s.run();
        expect(s.observed.reasons).toEqual(['stop_healing', 'release_heal_failed']);
        expect(s.observed.preferences).toEqual(['cmp-4', 'cmp-4']);
        expect(s.stored()).toMatchObject({ phase: 'failed', reason: 'release_heal_failed' });
        expect(s.calls.leases).toBe(0);
    });
    it('a heal still pending when the driver\'s stop budget ends fails as release_heal_timeout, not stop_timeout', async () => {
        const s = harness({}, { stop: 'release_stuck' });
        await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps);
        await s.run();
        expect(new Set(s.observed.reasons)).toEqual(new Set(['stop_healing']));
        expect(s.stored()).toMatchObject({ phase: 'failed', reason: 'release_heal_timeout' });
        expect(s.calls.leases).toBe(0);
    });
});

describe('switchConfiguration: everything that is not RUNNING', () => {
    it('STOPPED stores the preference only (next_start); nothing starts', async () => {
        const s = harness({ state: 'STOPPED' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps))
            .toMatchObject({ ok: true, effective: 'next_start', current: 'std-2', target: 'cmp-8' });
        expect(h.preference).toBe('cmp-8');
        expect(s.stored()).toBeUndefined();
        await s.run();
        expect(s.calls).toMatchObject({ stop: 0, ensure: 0 });
    });
    it('the size it already runs is stored, never restarted', async () => {
        const s = harness({ instance_type: 'm6i.xlarge' });
        h.preference = 'cmp-8';
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps))
            .toMatchObject({ ok: true, effective: 'next_start', current: 'cmp-4', target: 'cmp-4' });
        expect(h.preference).toBe('cmp-4');
        expect(s.calls.stop).toBe(0);
    });
    it.each(['LEASED', 'STARTING', 'MOUNTING', 'DRAINING', 'STOPPING', 'RECOVERING'])('%s is computer_busy', async state => {
        const s = harness({ state });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'computer_busy' });
        expect(s.store.setSizePreference).not.toHaveBeenCalled();
    });
    it('another owner\'s placement, or no live owned row, is foreign_computer', async () => {
        const s = harness({ owner_user_id: '33333333-3333-4333-8333-333333333333' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'foreign_computer' });
        const t = harness();
        h.owned = false;
        expect(await switchComputerConfiguration(t.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, t.deps)).toEqual({ ok: false, reason: 'foreign_computer' });
        expect(t.store.setSizePreference).not.toHaveBeenCalled();
    });
    it.each([
        ['Standard plan', () => { h.plan = { sku: 'standard_monthly_v3', status: 'active', offer: { machineChoice: ['std-2'] } }; }],
        ['inactive Premium', () => { h.plan = { ...h.plan, status: 'past_due' }; }],
        ['payment issue', () => { h.entitlement = { ...h.entitlement, paymentIssue: true }; }],
        ['no allowance', () => { h.entitlement = { ...h.entitlement, status: 'expired' }; }],
    ])('%s is not_entitled, before anything else is written', async (_name, arrange) => {
        arrange();
        const s = harness();
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-8', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'not_entitled' });
        expect(s.store.setSizePreference).not.toHaveBeenCalled();
        expect(s.preflight).not.toHaveBeenCalled();
    });
    it('the Cloudflare size and a malformed request id are not_entitled', async () => {
        const s = harness();
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'free-cf', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'not_entitled' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'x' }, s.deps)).toEqual({ ok: false, reason: 'not_entitled' });
    });
});

describe('restartComputer: the whole computer, on the same size', () => {
    it('stops and wakes on the size it ran, even when the next-start preference differs; path restart', async () => {
        const s = harness({ instance_type: 'm6i.xlarge' });
        h.preference = 'cmp-8';
        const out = await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps);
        expect(out).toEqual({ ok: true, transitionId: s.stored()!.transitionId, path: 'restart', size: 'cmp-4' });
        await s.run();
        expect(s.calls).toMatchObject({ stop: 1, leases: 1, leasedSizes: ['cmp-4'] });
        expect(s.p()).toMatchObject({ state: 'RUNNING', instance_type: 'm6i.xlarge', lease_epoch: 8 });
        expect(s.stored()).toMatchObject({ kind: 'restart', phase: 'done' });
        expect(h.preference).toBe('cmp-8');
        expect((await readComputerMeta(s.fake.db, computer))!.transition!.kind).toBe('restart');
    });
    it('the same request twice is one restart; a restart during a switch is switch_in_progress', async () => {
        const s = harness();
        const a = await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps);
        expect(await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps)).toEqual(a);
        expect(await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0002' }, s.deps)).toEqual({ ok: false, reason: 'switch_in_progress' });
        expect(await switchComputerConfiguration(s.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, s.deps)).toEqual({ ok: false, reason: 'switch_in_progress' });
    });
    it.each([['STOPPED', 'not_running'], ['LEASED', 'busy'], ['DRAINING', 'busy']])('%s answers %s without a stop', async (state, reason) => {
        const s = harness({ state });
        expect(await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps)).toEqual({ ok: false, reason });
        expect(s.calls.stop).toBe(0);
    });
    it('a foreign computer is refused before any write', async () => {
        const s = harness({ owner_user_id: '33333333-3333-4333-8333-333333333333' });
        expect(await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps)).toEqual({ ok: false, reason: 'foreign_computer' });
        expect(h.writes).toBe(0);
    });
    it('TRACE-PLAN Phase 0: every compute-transition line names the computer by its first eight characters only', async () => {
        const info = vi.mocked(console.info);
        const s = harness();
        await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps);
        await s.run();
        const lines = info.mock.calls.map(c => String(c[0])).filter(l => l.includes('"event":"compute-transition"')).map(l => JSON.parse(l) as Record<string, unknown>);
        expect(lines.map(l => l.phase)).toEqual(['requested', 'done']);
        for (const line of lines) expect(line.computer8).toBe('abcdefab');
        expect(info.mock.calls.map(c => String(c[0])).join('\n')).not.toContain(C);
    });
});

// Incident da062ae8 (FIX-DESIGN §1b): the Worker judged epoch 7's tunnel lost while EC2 still runs the host.
describe('da062ae8: a lost tunnel replaces the host once per epoch (stopped for its own reason, disks kept, woken cold)', () => {
    const lost = { generation: 3, leaseEpoch: 7 };
    const ec2 = (state: string | null) => vi.fn(async () => (state === null ? null : { state }));
    const record = (over: Partial<ComputerTransition> = {}): ComputerTransition => ({ v: 1, transitionId: '55555555-5555-4555-8555-555555555555',
        requestId: hostLostRequestId(7), kind: 'restart', computerId: C, userId: U, current: 'std-2', target: 'std-2', phase: 'failed',
        reason: 'stop_timeout', fromGeneration: 3, fromLeaseEpoch: 7, requestedAt: '2026-10-28T09:50:00.000Z', stoppingAt: '2026-10-28T09:50:00.000Z',
        wakingAt: null, endedAt: '2026-10-28T09:54:00.000Z', ...over });

    it('RUNNING, no job, EC2 running: one restart named for the epoch; the stop says host_tunnel_lost; every wake asks for a cold host', async () => {
        const s = harness();
        const describe = ec2('running');
        expect(await replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe })).toBe('started');
        expect(describe).toHaveBeenCalledExactlyOnceWith('ap-south-1', 'i-1');
        expect(s.stored()).toMatchObject({ kind: 'restart', requestId: 'host-lost-e7', phase: 'requested', fromGeneration: 3, fromLeaseEpoch: 7,
            current: 'std-2', target: 'std-2' });
        // A second ask about the same epoch while it runs is the same replacement, never a second one.
        expect(await replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe })).toBe('in_flight');
        expect(h.writes).toBe(1);
        await s.run();
        expect(s.calls.stopReasons).toEqual(['host_tunnel_lost']);
        expect(s.calls.ensureOpts.length).toBeGreaterThan(0);
        for (const opts of s.calls.ensureOpts) expect(opts.preferColdHost).toBe(true);
        expect(s.p()).toMatchObject({ state: 'RUNNING', instance_type: 'm6i.large', generation: 4, lease_epoch: 8, volume_id: 'vol-1' });
        expect(s.stored()).toMatchObject({ requestId: 'host-lost-e7', phase: 'done' });
        // The replaced epoch can never be replaced again.
        expect(await replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe })).toBe('epoch_moved');
    });

    it('a user restart (positive control) stops as user and wakes with no cold preference', async () => {
        const s = harness();
        await restartWholeComputer(s.fake.db, computer, { requestId: 'restart-0001' }, s.deps);
        await s.run();
        expect(s.calls.stopReasons).toEqual(['user']);
        for (const opts of s.calls.ensureOpts) expect(opts).not.toHaveProperty('preferColdHost');
    });

    it('at most one per epoch: a finished replacement of this epoch (failed or done) is never repeated', async () => {
        for (const phase of ['failed', 'done'] as const) {
            const s = harness();
            h.metadata = { transition: record({ phase }) }; h.writes = 0;
            expect(await replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe: ec2('running') })).toBe('already_replaced');
            await s.run();
            expect(h.writes).toBe(0);
            expect(s.calls.stop).toBe(0);
        }
    });

    it('two windows seeing the same loss at once start ONE replacement', async () => {
        const s = harness();
        const outcomes = await Promise.all([1, 2, 3].map(() => replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe: ec2('running') })));
        expect(outcomes.filter(o => o === 'started')).toHaveLength(1);
        expect(outcomes.filter(o => o !== 'started').every(o => o === 'in_flight')).toBe(true);
        await s.run();
        expect(s.calls.stop).toBe(1);
        expect(s.calls.leases).toBe(1);
    });

    it.each([
        ['EC2 says stopped (the guest-stop reconcile owns it)', {}, ec2('stopped'), 'ec2_not_running'],
        ['EC2 says terminated (the lost-instance reconcile owns it)', {}, ec2('terminated'), 'ec2_not_running'],
        ['EC2 cannot say', {}, ec2(null), 'ec2_unknown'],
        ['the describe fails', {}, vi.fn(async () => { throw new Error('throttled'); }), 'ec2_unknown'],
        ['a lifecycle job is pending', { lifecycle_job_id: '33333333-3333-4333-8333-333333333333', lifecycle_digest: 'd'.repeat(64) }, ec2('running'), 'lifecycle_pending'],
        ['an enrollment is pending', { enroll_nonce_hash: 'e'.repeat(64) }, ec2('running'), 'lifecycle_pending'],
        ['the epoch already moved', { lease_epoch: 8 }, ec2('running'), 'epoch_moved'],
        ['the placement is not RUNNING', { state: 'DRAINING' }, ec2('running'), 'not_running'],
    ] as const)('%s: nothing is stopped or written (%s)', async (_label, row, describe, outcome) => {
        const s = harness(row as Record<string, unknown>);
        expect(await replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe })).toBe(outcome);
        await s.run();
        expect(h.writes).toBe(0);
        expect(s.calls.stop).toBe(0);
    });

    it('another transition in flight, or a billing gate that would refuse the wake: no stop', async () => {
        const busy = harness();
        await switchComputerConfiguration(busy.fake.db, computer, { size: 'cmp-4', requestId: 'click-000001' }, busy.deps);
        expect(await replaceLostAwsHost(busy.fake.db, computer, lost, { ...busy.deps, describe: ec2('running') })).toBe('transition_busy');
        const gated = harness();
        h.metadata = {}; h.writes = 0; h.gate = { allowed: false, reason: 'fair_use_paused' };
        expect(await replaceLostAwsHost(gated.fake.db, computer, lost, { ...gated.deps, describe: ec2('running') })).toBe('not_entitled');
        await gated.run();
        expect(h.writes).toBe(0);
        expect(gated.calls.stop).toBe(0);
    });

    it('every outcome is one bounded aws-host-replace line (computer8, epoch, outcome)', async () => {
        const info = vi.mocked(console.info);
        const s = harness();
        await replaceLostAwsHost(s.fake.db, computer, lost, { ...s.deps, describe: ec2('stopped') });
        const lines = info.mock.calls.map(c => String(c[0])).filter(l => l.includes('"event":"aws-host-replace"')).map(l => JSON.parse(l) as Record<string, unknown>);
        expect(lines).toEqual([{ event: 'aws-host-replace', computer8: 'abcdefab', generation: 3, leaseEpoch: 7, outcome: 'ec2_not_running' }]);
    });

    describe('while the replacement is in flight the routes answer it, and the stop hold never holds it', () => {
        const inFlight = (over: Partial<ComputerTransition> = {}) => record({ phase: 'waking', reason: null, wakingAt: new Date(Date.now() - 5_000).toISOString(),
            stoppingAt: new Date(Date.now() - 60_000).toISOString(), requestedAt: new Date(Date.now() - 61_000).toISOString(), endedAt: null, ...over });
        /** The fake placement DB plus the last run's end (`ezil_compute_usage`), 0.23 s ago. */
        const withLastStop = (s: ReturnType<typeof harness>) => ({ ...s.fake.db, execute: async (query: Parameters<typeof s.fake.db.execute>[0]) =>
            new PgDialect().sqlToQuery(query).sql.includes('placement:usage-last-stop') ? [{ stopped_at: new Date(Date.now() - 230) }] : s.fake.db.execute(query) });

        it('STOPPED mid-replacement: sandbox_starting with the launch budget, never computer_stopped', async () => {
            const s = harness({ state: 'STOPPED' });
            h.metadata = { transition: inFlight() };
            expect(await hostReplacementAnswer(s.fake.db, computer)).toEqual({ ok: false, error: 'host_replacing', errorCode: 'sandbox_starting',
                retryable: true, provider: 'cloudflare-guacamole', computeProvider: 'aws-ec2', reason: 'sandbox_starting:host_replacing', computeLaunching: true });
            expect(await stopCooldownAnswer(withLastStop(s), computer)).toBeNull();
        });

        it('positive controls: a user restart, a finished replacement, or no transition keeps the 60 s hold and answers nothing here', async () => {
            for (const transition of [inFlight({ requestId: 'restart-0001' }), record({ phase: 'done' }), undefined]) {
                const s = harness({ state: 'STOPPED' });
                h.metadata = transition ? { transition } : {};
                expect(await hostReplacementAnswer(s.fake.db, computer)).toBeNull();
                expect(await stopCooldownAnswer(withLastStop(s), computer)).toMatchObject({ errorCode: 'computer_stopped' });
            }
        });

        it('RUNNING (the lost epoch before its stop, or the new one after) adds no answer', async () => {
            const s = harness();
            h.metadata = { transition: inFlight({ phase: 'requested', stoppingAt: null, wakingAt: null }) };
            expect(await hostReplacementAnswer(s.fake.db, computer)).toBeNull();
        });
    });
});
