import { afterEach, describe, expect, it, vi } from 'vitest';

import { readBillingConfig } from '../config';
import type { SubscriptionRow } from '../meters';
import type { BillingDeps, BillingStore, GrantRow, PaymentIssueRow, StoredComputeEpoch } from '../ports';
import { freeSkuFor } from './catalog';
import { CATALOG_V2, SIZES, type ComputeEpoch } from './contract';
import { billingMeteringActive, billingV2EntitlementReader, computeGrantPending, loadComputeBillingState, gateComputerStart, openComputeEpochAtReady, paidComputeUnmeteredState } from './compute-access';
import { paidComputeUnmetered } from '../../lib/compute/paid-compute-policy';
import { buildSummaryV2 } from './summary';
import { buildSummaryV3 } from '../v3/summary';
import { CATALOG_V3 } from '../v3/contract';
import * as rating from './rating';
import * as admissionV3 from '../v3/admission';
import { epochSeconds, isoSeconds } from './time';
import { resolveEntitlement } from '../../lib/compute/tier';
import type { OperatorEntitlementRow } from '../v3/operator-access';
import type { AccessRow } from '../v3/effective-access';

vi.mock('../deps', () => ({ getBillingDeps: vi.fn(() => { throw new Error('Inject billing deps'); }) }));

const USER = 'user_a';
const START = '2026-10-10T00:00:00Z';
const END = '2026-11-10T00:00:00Z';
const NOW = new Date('2026-10-18T12:00:00.789Z');
const MONTH = { start: '2026-10-01T00:00:00Z', end: '2026-11-01T00:00:00Z' };
type Input = Parameters<typeof buildSummaryV2>[0];

const subscription = (over: Partial<SubscriptionRow> = {}): SubscriptionRow => ({
    stripeSubscriptionId: 'sub_a', sku: 'standard_monthly_v2', status: 'active',
    currentPeriodStart: new Date(START), currentPeriodEnd: new Date(END), cancelAtPeriodEnd: false, ...over,
});
const grant = (over: Partial<GrantRow> = {}): GrantRow => ({
    id: 'grant_a', userId: USER, subscriptionId: 'sub_a', meter: 'compute_std_seconds', kind: 'plan_period',
    amount: BigInt(216000), periodStart: new Date(START), periodEnd: new Date(END),
    sourceType: 'invoice', sourceId: 'in_a', createdAt: NOW, ...over,
});
const issue = (over: Partial<PaymentIssueRow> = {}): PaymentIssueRow => ({
    stripeInvoiceId: 'in_issue', userId: USER, subscriptionId: 'sub_a', invoiceKind: 'subscription',
    issue: 'payment_failed', hostedInvoiceUrl: null, stripeEventCreated: NOW, updatedAt: NOW, resolvedAt: null, ...over,
});
const epoch = (readyAt: string, endedAt: string): ComputeEpoch => ({
    id: readyAt, userId: USER, computerId: 'computer_a', size: 'cmp-8', weight: 4,
    readyAt, endedAt, endReason: 'user_stop', overheadSeconds: 0,
});

function stored(epoch: Input['epochs'][number]): StoredComputeEpoch {
    return { lastHeartbeatAt: null, ...epoch, deadlineAt: epoch.deadlineAt ?? null };
}

function fixture(over: Partial<Input> = {}) {
    const input: Input = {
        config: readBillingConfig({ BILLING_TAB_ENABLED: '1' }), now: NOW, userCreatedAt: null,
        subs: [], epochs: [], grants: [], consent: null, planChanges: [], paymentIssues: [],
        storage: [], sizePreference: null, hasCustomer: false, ...over,
    };
    const calls: { name: string; args: unknown[] }[] = [];
    // Product entitlements v1: the account's operator assignments (none unless a test adds them).
    const operator: AccessRow[] = [];
    const methods = {
        subscriptionsFor: async () => input.subs,
        operatorEntitlementsFor: async () => [...operator],
        userCreatedAt: async () => input.userCreatedAt,
        openPlanChanges: async () => [...input.planChanges],
        epochsFor: async (_userId: string, since: Date) => input.epochs.filter(e => e.endedAt === null || new Date(e.endedAt) > since).map(stored),
        openEpochFor: async (computerId: string) => {
            const epoch = input.epochs.find(e => e.computerId === computerId && e.endedAt === null);
            return epoch ? stored(epoch) : null;
        },
        openEpoch: async (data: Parameters<BillingStore['openEpoch']>[0]) => {
            const existing = input.epochs.find(e => e.computerId === data.computerId && e.endedAt === null);
            if (existing) return { status: 'exists' as const, epoch: stored(existing) };
            const concurrent = input.epochs.find(e => e.userId === data.userId && e.endedAt === null);
            if (concurrent) return { status: 'concurrent' as const, epoch: stored(concurrent) };
            const ready = epochSeconds(data.readyAt, 'ceil');
            const opened = stored({ id: 'new_epoch', userId: data.userId, computerId: data.computerId, size: data.size,
                weight: SIZES[data.size].weight, readyAt: isoSeconds(ready), endedAt: null, endReason: null,
                overheadSeconds: data.overheadSeconds ?? 0,
                deadlineAt: data.deadlineAt == null ? null : isoSeconds(Math.max(ready, Math.min(ready + (data.sessionMaxSeconds === null ? Infinity : 21600), epochSeconds(data.deadlineAt)))) });
            input.epochs = [...input.epochs, opened];
            return { status: 'opened' as const, epoch: opened };
        },
        touchEpoch: async () => { throw new Error('Unused touchEpoch'); },
        openEpochsForSweep: async () => { throw new Error('Unused openEpochsForSweep'); },
        policyClosedEpochsSince: async () => { throw new Error('Unused policyClosedEpochsSince'); },
        grantsForPeriod: async () => [...input.grants],
        latestConsent: async () => input.consent,
        openPaymentIssues: async () => [...input.paymentIssues],
        sizePreference: async () => input.sizePreference,
    } satisfies Partial<BillingStore>;
    const store = new Proxy(methods, {
        get(target, key) {
            if (!(key in target)) throw new Error(`Unexpected store access: ${String(key)}`);
            return (...args: unknown[]) => {
                calls.push({ name: String(key), args });
                return Reflect.apply(target[key as keyof typeof target], target, args);
            };
        },
    }) as unknown as BillingStore;
    const deps: BillingDeps = { config: input.config, store, stripe: null, usage: null, now: () => NOW };
    return { input, deps, calls, operator };
}

afterEach(() => vi.restoreAllMocks());

describe('loadComputeBillingState', () => {
    it('Free uses the catalog allowance and UTC month, with the exact Billing summary', async () => {
        const { deps, input, calls } = fixture({ epochs: [epoch('2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z')] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({
            planSku: 'free_v3', family: 'free', planActive: true, delinquent: false, paymentIssue: false,
            upgradePending: false, entitledSize: 'free-cf', provider: 'cloudflare', window: MONTH,
            usedStdSeconds: 14400, allowanceStdSeconds: CATALOG_V2[freeSkuFor(null)].allowanceStdSeconds, overage: null,
        });
        expect(state.summary).toEqual(buildSummaryV3(input));
        // Product entitlements v1 adds one read (operator grants); with none, nothing else changes.
        expect(calls.map(c => c.name).sort()).toEqual([
            'epochsFor', 'grantsForPeriod', 'openPaymentIssues', 'openPlanChanges', 'operatorEntitlementsFor', 'sizePreference', 'subscriptionsFor', 'userCreatedAt',
        ]);
    });

    it.each([
        ['standard_monthly_v2', 'standard', null, 'std-2'],
        ['compute_monthly_v2', 'compute', 'cmp-8', 'cmp-8'],
        ['compute_monthly_v2', 'compute', 'free-cf', 'std-2'],
        ['pro_monthly_v1', 'pro_legacy', null, 'std-2'],
    ] as const)('%s (%s), preference %s selects %s', async (sku, family, sizePreference, entitledSize) => {
        const { deps, input, calls } = fixture({ subs: [subscription({ sku })], grants: [grant()], sizePreference,
            epochs: [epoch(START, '2026-10-10T01:00:00Z')] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: sku, family, planActive: true, entitledSize, provider: 'aws',
            paymentIssue: false, window: { start: START, end: END }, usedStdSeconds: 14400, allowanceStdSeconds: 216000 });
        expect(state.summary).toEqual(buildSummaryV2(input));
        expect(calls.find(c => c.name === 'grantsForPeriod')?.args).toEqual([
            USER, { start: new Date(START), end: new Date(END) },
            family === 'pro_legacy' ? ['compute_std_seconds', 'workspace_seconds'] : ['compute_std_seconds'],
        ]);
        expect(calls.find(c => c.name === 'latestConsent')?.args).toEqual([USER, 'sub_a']);
    });

    it.each(['past_due', 'incomplete'])('%s falls back to Free and includes usage BEFORE the paid period', async status => {
        const { deps, calls } = fixture({ subs: [subscription({ status })], grants: [grant()], epochs: [
            epoch('2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z'), epoch(START, '2026-10-10T01:00:00Z'),
        ] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'free_v3', family: 'standard', planActive: false, delinquent: true,
            paymentIssue: true, entitledSize: 'free-cf', provider: 'cloudflare', window: MONTH,
            usedStdSeconds: 28800, allowanceStdSeconds: CATALOG_V2[freeSkuFor(null)].allowanceStdSeconds, overage: null });
        expect(state.summary.version === 2 && state.summary.compute.usedStdSeconds).toBe(14400);
        expect(calls.filter(c => c.name === 'epochsFor').map(c => c.args)).toEqual([[USER, new Date(START)], [USER, new Date(MONTH.start)]]);
    });

    it.each(['subscription', 'upgrade'] as const)('an unresolved %s payment issue on an active plan uses Free', async invoiceKind => {
        const { deps } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()],
            sizePreference: 'cmp-8', paymentIssues: [issue({ invoiceKind })] });
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ planSku: 'free_v3', planActive: true,
            paymentIssue: true, entitledSize: 'free-cf', provider: 'cloudflare', window: MONTH,
            allowanceStdSeconds: CATALOG_V2[freeSkuFor(null)].allowanceStdSeconds, overage: null });
    });

    it.each(['payment_failed', 'requires_action'] as const)('unpaid overage (%s) keeps the paid AWS size and only disables overage', async payment => {
        const { deps } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()],
            sizePreference: 'cmp-8', paymentIssues: [issue({ invoiceKind: 'overage', issue: payment })],
            consent: { id: BigInt(1), userId: USER, subscriptionId: 'sub_a', enabled: true, capCents: 1200,
                termsVersion: 'overage-v2-2026-10-18', catalogVersion: 2, rateCentsPerStdHour: 25, actor: 'user', acceptedAt: NOW } });
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ planSku: 'compute_monthly_v2',
            planActive: true, paymentIssue: false, entitledSize: 'cmp-8', provider: 'aws',
            allowanceStdSeconds: 216000, overage: { enabled: false, capCents: 1200 },
            summary: { plan: { paymentIssue: 'overage_unpaid' }, overage: { enabled: false, capCents: 1200 } } });
    });

    it('resolved, voided and unrelated subscription issues do not revoke the current paid size', async () => {
        const { deps } = fixture({ subs: [subscription()], paymentIssues: [
            issue({ resolvedAt: NOW }), issue({ issue: 'voided' }), issue({ subscriptionId: 'sub_old' }),
        ] });
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ paymentIssue: false, entitledSize: 'std-2', provider: 'aws' });
    });

    it('a pending upgrade comes from the Billing summary and retains the current paid size', async () => {
        const { deps, input } = fixture({ subs: [subscription()], planChanges: [{
            id: 'change_a', userId: USER, subscriptionId: 'sub_a', kind: 'upgrade', state: 'pending',
            fromSku: 'standard_monthly_v2', toSku: 'compute_monthly_v2', stripeInvoiceId: 'in_upgrade',
            stripeScheduleId: null, hostedInvoiceUrl: null, effectiveAt: null, expiresAt: null, createdAt: NOW, updatedAt: NOW,
        }] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ upgradePending: true, entitledSize: 'std-2', planActive: true });
        expect(state.summary).toEqual(buildSummaryV2(input));
    });

    it('active Compute keeps the summary overage consent and cap', async () => {
        const { deps, input } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], consent: {
            id: BigInt(1), userId: USER, subscriptionId: 'sub_a', enabled: true, capCents: 1200,
            termsVersion: 'overage-v2-2026-10-18', catalogVersion: 2, rateCentsPerStdHour: 25, actor: 'user', acceptedAt: NOW,
        } });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state.overage).toEqual({ enabled: true, capCents: 1200 });
        expect(state.summary).toEqual(buildSummaryV2(input));
    });

    it('fallback reuses epochs if the paid period starts before the current UTC month', async () => {
        const { deps, calls } = fixture({ subs: [subscription({ status: 'past_due',
            currentPeriodStart: new Date('2026-09-20T00:00:00Z'), currentPeriodEnd: new Date('2026-10-20T00:00:00Z'),
        })], epochs: [epoch('2026-09-30T23:00:00Z', '2026-10-01T01:00:00Z')] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ window: MONTH, usedStdSeconds: 14400, paymentIssue: true });
        expect(calls.filter(c => c.name === 'epochsFor')).toHaveLength(1);
    });
});

describe('billingV2EntitlementReader', () => {
    it('metering inactive returns null with ZERO store calls, even if other billing flags are on', async () => {
        const { deps, calls } = fixture({ config: readBillingConfig({ PRICING_PAGE_ENABLED: '1', CHECKOUT_ENABLED: '1' }) });
        expect(billingMeteringActive(deps.config)).toBe(false);
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toBeNull();
        expect(calls).toEqual([]);
    });

    it.each([{ BILLING_TAB_ENABLED: '1' }, { BILLING_ENFORCEMENT: '1' }])('either metering flag reads billing (%j)', async config => {
        const { deps } = fixture({ config: readBillingConfig(config), subs: [subscription({ sku: 'compute_monthly_v2' })], grants:[grant()], sizePreference: 'cmp-8' });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toEqual({ source: 'billing_v2',
            status: 'active', planId: 'compute_monthly_v2', size: 'cmp-8', provider: 'aws', paymentIssue: false, grantPending: false });
    });

    it('a failed billing read is logged and resolves as no entitlement', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { deps } = fixture();
        deps.store.subscriptionsFor = async () => { throw new Error('billing unavailable'); };
        expect(await resolveEntitlement(USER, billingV2EntitlementReader(() => deps))).toBeNull();
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

const COMPUTER = 'computer_a';
const READY = new Date('2026-10-18T13:00:00Z');
const gate = (deps: BillingDeps, overrides: Partial<Parameters<typeof gateComputerStart>[0]> = {}) =>
    gateComputerStart({ deps, userId: USER, computerId: COMPUTER, kind: 'aws-ec2', instanceType: 'm6i.large', now: NOW, ...overrides });
const open = (deps: BillingDeps, overrides: Partial<Parameters<typeof openComputeEpochAtReady>[0]> = {}) =>
    openComputeEpochAtReady({ deps, userId: USER, computerId: COMPUTER, size: 'cmp-4', readyAt: READY, overheadSeconds: 12, ...overrides });
const running = (computerId = COMPUTER): StoredComputeEpoch => stored({
    ...epoch(NOW.toISOString(), NOW.toISOString()), computerId, endedAt: null, endReason: null,
});
const enforced = () => readBillingConfig({ BILLING_ENFORCEMENT: '1' });

describe('gateComputerStart', () => {
    it.each([
        ['standard_monthly_v2', true], ['standard_monthly_v2', false],
        ['premium_monthly_v3', true], ['premium_monthly_v3', false],
    ] as const)('%s rejects unlisted AWS types with enforcement %s without rating them', async (sku, enforcement) => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const legacyAdmit = vi.spyOn(rating, 'admitStart');
        const v3Admit = vi.spyOn(admissionV3, 'admitStart');
        const { deps } = fixture({ config: readBillingConfig({ BILLING_TAB_ENABLED: '1', BILLING_ENFORCEMENT: enforcement ? '1' : '0' }),
            subs: [subscription({ sku })], grants: [grant()] });
        for (const instanceType of ['m7g.large', '', 'toString', '__proto__', 'constructor']) {
            const decision = { admit: false, reason: 'size_not_allowed' };
            expect(await gate(deps, { instanceType })).toEqual(enforcement
                ? { allowed: false, reason: 'size_not_allowed' } : { allowed: true, shadow: decision });
            if (!enforcement) expect(info).toHaveBeenLastCalledWith('[billing.gate] shadow', { userId: USER, computerId: COMPUTER, decision });
        }
        expect(legacyAdmit).not.toHaveBeenCalled();
        expect(v3Admit).not.toHaveBeenCalled();
        if (enforcement) expect(info).not.toHaveBeenCalled();
    });

    it('an unlisted AWS type does not affect a Cloudflare start', async () => {
        const { deps } = fixture({ config: enforced(), subs: [subscription()], grants: [grant()] });
        expect(await gate(deps, { kind: 'cloudflare', instanceType: 'm7g.large' })).toEqual({ allowed: true });
    });

    it('metering off makes zero store calls', async () => {
        const { deps, calls } = fixture({ config: readBillingConfig({}) });
        expect(await gate(deps)).toEqual({ allowed: true });
        expect(calls).toEqual([]);
    });

    it('an open epoch bypasses admission and every state read on repeated preview polls', async () => {
        const admit = vi.spyOn(rating, 'admitStart');
        const { deps, calls } = fixture({ config: enforced(), epochs: [running()] });
        expect(await gate(deps)).toEqual({ allowed: true });
        expect(calls.map(call => call.name)).toEqual(['openEpochFor']);
        expect(admit).not.toHaveBeenCalled();
    });

    it.each([true, false])('exhausted Standard with enforcement %s', async enforcement => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const { deps } = fixture({ config: readBillingConfig({ BILLING_TAB_ENABLED: '1', BILLING_ENFORCEMENT: enforcement ? '1' : '0' }),
            subs: [subscription()], grants: [grant({ amount: BigInt(14400) })], epochs: [epoch(START, '2026-10-10T01:00:00Z')] });
        const decision = { admit: false, reason: 'allowance_exhausted' };
        expect(await gate(deps)).toEqual(enforcement
            ? { allowed: false, reason: 'allowance_exhausted' } : { allowed: true, shadow: decision });
        if (enforcement) expect(info).not.toHaveBeenCalled();
        else {
            expect(info).toHaveBeenCalledExactlyOnceWith('[billing.gate] shadow', { userId: USER, computerId: COMPUTER, decision });
        }
    });

    it('Compute at the overage cap refuses', async () => {
        const { deps } = fixture({ config: enforced(), subs: [subscription({ sku: 'compute_monthly_v2' })],
            grants: [grant({ amount: BigInt(14256) })], epochs: [epoch(START, '2026-10-10T01:00:00Z')],
            consent: { id: BigInt(1), userId: USER, subscriptionId: 'sub_a', enabled: true, capCents: 1,
                termsVersion: 'overage-v2-2026-10-18', catalogVersion: 2, rateCentsPerStdHour: 25, actor: 'user', acceptedAt: NOW } });
        expect(await gate(deps)).toEqual({ allowed: false, reason: 'overage_cap_reached' });
    });

    it('another computer running refuses even if its epoch predates the billing window', async () => {
        const { deps } = fixture({ config: enforced(), subs: [subscription()], grants: [grant()],
            epochs: [{ ...running('computer_b'), readyAt: '2026-09-01T00:00:00Z' }] });
        expect(await gate(deps)).toEqual({ allowed: false, reason: 'concurrent_limit' });
    });

    it.each(['past_due', 'incomplete'])('AWS with a %s subscription refuses for payment', async status => {
        const { deps } = fixture({ config: enforced(), subs: [subscription({ status })], grants: [grant()] });
        expect(await gate(deps)).toEqual({ allowed: false, reason: 'payment_issue' });
        expect(await gate(deps, { instanceType: null })).toEqual({ allowed: false, reason: 'payment_issue' });
    });

    it.each(['payment_failed', 'requires_action'] as const)('AWS with a subscription %s issue refuses', async payment => {
        const { deps } = fixture({ config: enforced(), subs: [subscription()], grants: [grant()], paymentIssues: [issue({ issue: payment })] });
        expect(await gate(deps)).toEqual({ allowed: false, reason: 'payment_issue' });
    });

    it('delinquent Cloudflare uses the active Free allowance, including its earlier monthly usage', async () => {
        const admit = vi.spyOn(admissionV3, 'admitStart');
        const { deps } = fixture({ config: enforced(), subs: [subscription({ status: 'past_due' })], grants: [grant()],
            epochs: [epoch('2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z')] });
        expect(await gate(deps, { kind: 'cloudflare', instanceType: null })).toEqual({ allowed: true });
        expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ sku: 'free_v3', planActive: true, legacyFree: true,
            paymentIssue: false, usedSeconds: 14400 }));
    });

    it('a paid user with a pre-existing Cloudflare computer is admitted as std-2', async () => {
        const admit = vi.spyOn(rating, 'admitStart');
        const { deps } = fixture({ config: enforced(), subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()], sizePreference: 'cmp-8' });
        expect(await gate(deps, { kind: 'cloudflare', instanceType: null })).toEqual({ allowed: true });
        expect(admit).toHaveBeenCalledWith(expect.objectContaining({ size: 'std-2', planSku: 'compute_monthly_v2', paymentIssue: false }));
    });

    it.each(['m6i.large', 'm6i.xlarge', null])('AWS type %s gates the entitled size before resizing', async instanceType => {
        const admit = vi.spyOn(rating, 'admitStart');
        const { deps } = fixture({ config: enforced(), subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()], sizePreference: 'cmp-8' });
        expect(await gate(deps, { instanceType })).toEqual({ allowed: true });
        expect(admit).toHaveBeenCalledWith(expect.objectContaining({ size: 'cmp-8' }));
    });

    it('a downgraded Standard plan admits the next open at std-2 despite its old cmp-4 placement', async () => {
        const { deps } = fixture({ config: enforced(), subs: [subscription()], grants: [grant()] });
        expect(await gate(deps, { instanceType: 'm6i.xlarge' })).toEqual({ allowed: true });
    });

    it('a successful shadow decision is logged once and allowed', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const { deps } = fixture({ subs: [subscription()], grants: [grant()] });
        expect(await gate(deps)).toMatchObject({ allowed: true, shadow: { admit: true, size: 'std-2' } });
        expect(info).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('state read failure with enforcement %s', async enforcement => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { deps } = fixture({ config: readBillingConfig({ BILLING_TAB_ENABLED: '1', BILLING_ENFORCEMENT: enforcement ? '1' : '0' }) });
        deps.store.subscriptionsFor = async () => { throw new Error('unavailable'); };
        expect(await gate(deps)).toEqual(enforcement ? { allowed: false, reason: 'billing_unavailable' } : { allowed: true });
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('open-epoch read failure with enforcement %s', async enforcement => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { deps } = fixture({ config: readBillingConfig({ BILLING_TAB_ENABLED: '1', BILLING_ENFORCEMENT: enforcement ? '1' : '0' }) });
        deps.store.openEpochFor = async () => { throw new Error('unavailable'); };
        expect(await gate(deps)).toEqual(enforcement ? { allowed: false, reason: 'billing_unavailable' } : { allowed: true });
    });
});

describe('openComputeEpochAtReady', () => {
    it('metering off makes zero store calls', async () => {
        const { deps, calls } = fixture({ config: readBillingConfig({}) });
        expect(await open(deps)).toBe('inactive');
        expect(calls).toEqual([]);
    });

    it('2,000 standard seconds at cmp-4 stores a 1,000-second deadline measured from readiness', async () => {
        const realAdmit = rating.admitStart;
        vi.spyOn(rating, 'admitStart').mockImplementation(input => {
            const result = realAdmit(input);
            return result.admit ? { ...result, deadline: START } : result;
        });
        const { deps, calls } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant({ amount: BigInt(2000) })] });
        expect(await open(deps)).toMatchObject({ status: 'opened', deadlineAt: '2026-10-18T13:16:40Z',
            decision: { admit: true, maxRunSeconds: 1000 } });
        expect(calls.find(call => call.name === 'openEpoch')?.args).toEqual([{
            userId: USER, computerId: COMPUTER, subscriptionId: 'sub_a', size: 'cmp-4', readyAt: READY,
            deadlineAt: new Date('2026-10-18T13:16:40Z'), overheadSeconds: 12,
        }]);
    });

    it('large allowance is capped at 21,600 actual seconds', async () => {
        const { deps } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()] });
        expect(await open(deps)).toMatchObject({ deadlineAt: '2026-10-18T19:00:00Z', decision: { admit: true, maxRunSeconds: 21600 } });
    });

    it('a refused start is recorded due immediately at readyAt', async () => {
        const { deps, calls } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })] });
        expect(await open(deps)).toEqual({ status: 'opened', deadlineAt: '2026-10-18T13:00:00Z',
            decision: { admit: false, reason: 'allowance_exhausted' } });
        expect(calls.find(call => call.name === 'openEpoch')?.args[0]).toMatchObject({ deadlineAt: READY });
    });

    it('excludes this computer from running count and leaves an existing deadline and overhead untouched', async () => {
        const admit = vi.spyOn(rating, 'admitStart');
        const existing = { ...running(), deadlineAt: '2026-10-18T14:00:00Z', overheadSeconds: 3 };
        const { deps, input } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()], epochs: [existing] });
        expect(await open(deps)).toMatchObject({ status: 'exists', deadlineAt: existing.deadlineAt, decision: { admit: true } });
        expect(admit).toHaveBeenCalledWith(expect.objectContaining({ runningComputers: 0 }));
        expect(input.epochs).toEqual([existing]);
    });

    it('passes through and logs concurrency without opening another epoch', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const existing = running('computer_b');
        const { deps, input } = fixture({ subs: [subscription({ sku: 'compute_monthly_v2' })], grants: [grant()], epochs: [existing] });
        expect(await open(deps)).toMatchObject({ status: 'concurrent', decision: { admit: false, reason: 'concurrent_limit' } });
        expect(input.epochs).toEqual([existing]);
        expect(info).toHaveBeenCalledWith('[billing.epoch] concurrent', { userId: USER, computerId: COMPUTER, runningComputerId: 'computer_b' });
    });

    it('payment issues apply to AWS sizes, while delinquent Cloudflare can use Free', async () => {
        const make = () => fixture({ subs: [subscription({ status: 'past_due' })] }).deps;
        expect(await open(make(), { size: 'std-2' })).toMatchObject({ decision: { admit: false, reason: 'payment_issue' } });
        expect(await open(make(), { size: 'free-cf' })).toMatchObject({ decision: { admit: true } });
    });

    it.each(['subscriptionsFor', 'openEpoch'] as const)('%s failure is logged and never fails readiness', async method => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { deps } = fixture();
        deps.store[method] = async () => { throw new Error('unavailable'); };
        expect(await open(deps)).toBe('error');
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

describe('v3 compute enforcement', () => {
    it.each(['std-2', 'cmp-4', 'cmp-8'] as const)('flows selected %s through entitlement and resize admission, then ignores it after downgrade', async size => {
        const { deps, input } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }),
            subs: [subscription({ sku: 'premium_monthly_v3' })], grants: [grant({ amount: BigInt(1800000) })], sizePreference: size });
        const reader = billingV2EntitlementReader(() => deps);
        expect(await reader.read(USER)).toMatchObject({ size, provider: 'aws', status: 'active' });
        const spy = vi.spyOn(admissionV3, 'admitStart');
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: 'm6i.large', now: NOW })).toEqual({ allowed: true });
        expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ size }));
        input.subs = [subscription({ sku: 'standard_monthly_v3' })];
        expect(await reader.read(USER)).toMatchObject({ size: 'std-2', provider: 'aws' });
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: 'm6i.2xlarge', now: NOW })).toEqual({ allowed: true });
        expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ size: 'std-2' }));
    });
    // Paid compute policy v1: an unmetered paid session stores readiness + its six-hour session cap (the sweep ends it there,
    // never earlier for hours), which also marks it paid-era for the R1-04 drop rule (past Free's one hour).
    const paidEra = (readyAt: Date, maxRunSeconds: number) => ({ decision: { admit: true, maxRunSeconds },
        deadlineAt: new Date((Math.floor(readyAt.getTime() / 1000) + maxRunSeconds) * 1000).toISOString().replace('.000Z', 'Z') });
    // Paid compute policy v1 (founder e713d157): what used to be the 240-second cmp-8 floor no longer refuses a paid start.
    it.each([0, 239, 240])('Premium cmp-8 starts with %s standard-seconds of its grant left, with no hours cutoff', async remaining => {
        const { deps } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }),
            subs: [subscription({ sku: 'premium_monthly_v3' })], sizePreference: 'cmp-8',
            epochs: [epoch(START, '2026-10-10T01:00:00Z')], grants: [grant({ amount: BigInt(14400 + remaining) })] });
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: null, now: NOW }))
            .toEqual({ allowed: true });
        // The six-hour session, never the 60 s left of the grant.
        expect(await openComputeEpochAtReady({ deps, userId: USER, computerId: 'new', size: 'cmp-8', readyAt: NOW, overheadSeconds: 0 }))
            .toMatchObject({ status: 'opened', ...paidEra(NOW, 21_600) });
    });
    it('rates an existing paid Cloudflare machine at weight one despite a cmp-8 preference', async () => {
        const { deps } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }),
            subs: [subscription({ sku: 'premium_monthly_v3' })], sizePreference: 'cmp-8', grants: [grant({ amount: BigInt(60) })] });
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'cloudflare', instanceType: null, now: NOW })).toEqual({ allowed: true });
        // Weight one; the six-hour session cap.
        expect(await openComputeEpochAtReady({ deps, userId: USER, computerId: 'new', size: 'free-cf', readyAt: NOW, overheadSeconds: 0 }))
            .toMatchObject({ ...paidEra(NOW, 21_600), decision: { size: 'std-2' } });
    });

    it.each([
        ['standard_monthly_v3', 'std-2', 144000],
        ['premium_monthly_v3', 'cmp-8', 1800000],
    ] as const)('%s records weighted standard-seconds and opens with no hours cutoff (paid compute policy v1)', async (sku, size, allowance) => {
        const { deps, calls } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }),
            subs: [subscription({ sku })], grants: [grant({ amount: BigInt(allowance) })],
            epochs: [epoch(START, '2026-10-10T01:00:00Z')], sizePreference: 'cmp-8' });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: sku, entitledSize: size, sessionMaxSeconds: 21_600,
            usedStdSeconds: 14400, allowanceStdSeconds: allowance, overage: null });
        const readyAt = new Date('2026-10-18T13:00:00Z');
        expect(await openComputeEpochAtReady({ deps, userId: USER, computerId: 'new', size, readyAt, overheadSeconds: 0 }))
            .toMatchObject({ status: 'opened', ...paidEra(readyAt, 21_600) });
        expect(calls.find(call => call.name === 'epochsFor')?.args).toEqual([USER, new Date(START)]);
    });
    it('Free creates a one-hour deadline and refuses the next session with 59 seconds left', async () => {
        const { deps, input } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }) });
        expect(await openComputeEpochAtReady({ deps, userId: USER, computerId: 'new', size: 'free-cf', readyAt: NOW, overheadSeconds: 0 }))
            .toMatchObject({ decision: { admit: true, maxRunSeconds: 3600 } });
        input.epochs = Array.from({ length: 8 }, (_, i) => ({ ...epoch(`2026-10-10T0${i}:00:00Z`, `2026-10-10T0${i}:59:${i === 7 ? '01' : '59'}Z`), size: 'free-cf' as const, weight: 1 as const }));
        input.epochs[0]!.endedAt = '2026-10-10T01:00:00Z';
        for (let i = 1; i < 7; i++) input.epochs[i]!.endedAt = `2026-10-10T0${i + 1}:00:00Z`;
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'cloudflare', instanceType: null, now: NOW }))
            .toEqual({ allowed: false, reason: 'fair_use_paused' });
    });
    it('paid cancellation at period end keeps access only through the paid period', async () => {
        const {deps,input}=fixture({config:readBillingConfig({BILLING_ENFORCEMENT:'1'}),
            subs:[subscription({sku:'premium_monthly_v3',cancelAtPeriodEnd:true})], grants:[grant()]});
        const reader=billingV2EntitlementReader(()=>deps);
        expect(await reader.read(USER)).toMatchObject({provider:'aws',status:'active'});
        input.subs=[subscription({sku:'premium_monthly_v3',cancelAtPeriodEnd:true,currentPeriodEnd:NOW})];
        expect(await reader.read(USER)).toMatchObject({provider:'cloudflare',planId:'free_v3'});
        input.subs=[subscription({sku:'premium_monthly_v3',status:'canceled'})];
        expect(await reader.read(USER)).toMatchObject({provider:'cloudflare',planId:'free_v3'});
    });
    it('requires a paid-period receipt, and rejects revoked or foreign grants', async () => {
        const { deps, input } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }), subs: [subscription({ sku: 'standard_monthly_v3' })] });
        const gate = () => gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: null, now: NOW });
        expect(await gate()).toEqual({ allowed: false, reason: 'fair_use_paused' });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({status:'expired'});
        input.grants = [grant({ amount: BigInt(144000), subscriptionId: 'foreign' })];
        expect(await gate()).toEqual({ allowed: false, reason: 'fair_use_paused' });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({status:'expired'});
        input.grants = [grant({ amount: BigInt(144000) })];
        expect(await gate()).toEqual({ allowed: true });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({status:'active'});
        input.grants = [...input.grants, grant({ kind: 'revoke', amount: BigInt(-144000) })];
        expect(await gate()).toEqual({ allowed: false, reason: 'fair_use_paused' });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({status:'expired'});
    });
    // Paid compute policy v1 (founder e713d157): no hours cutoff for verified paid plans, the Standard trial included.
    const overGrant = () => Array.from({ length: 3 }, (_, i) => epoch(`2026-10-1${i + 1}T00:00:00Z`, `2026-10-1${i + 1}T23:00:00Z`)); // 69 h
    it.each([['active', 'standard_monthly_v3'], ['trialing', 'standard_monthly_v3'], ['active', 'premium_monthly_v3']] as const)(
        '%s %s past its 40 h grant starts, opens with no hours cutoff, and reads as exempt', async (status, sku) => {
            const { deps } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }), subs: [subscription({ sku, status })],
                grants: [grant({ amount: BigInt(144000) })], epochs: overGrant() });
            const state = await loadComputeBillingState(deps, USER, NOW);
            // Recorded past the 40 h grant, never clipped at it: each (pre-policy 23 h) session is rated to its six-hour
            // cap at cmp-8's weight four (3 × 6 h × 4 = 72 h), and it is never a refusal.
            expect(state.usedStdSeconds).toBe(3 * 21_600 * 4);
            expect(paidComputeUnmeteredState(state)).toBe(true);
            expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: null, now: NOW })).toEqual({ allowed: true });
            // Past the grant it still gets the whole six-hour session.
            expect(await openComputeEpochAtReady({ deps, userId: USER, computerId: 'new', size: 'std-2', readyAt: NOW, overheadSeconds: 0 }))
                .toMatchObject({ status: 'opened', ...paidEra(NOW, 21_600) });
            expect(paidComputeUnmetered(await billingV2EntitlementReader(() => deps).read(USER))).toBe(true);
            expect(state.summary).toMatchObject({ fairUse: { status: 'ok', policy: 'unmetered' } });
        });
    it.each([
        ['cancelled', { status: 'canceled' }], ['incomplete (never paid)', { status: 'incomplete' }],
        ['ended at period end', { cancelAtPeriodEnd: true, currentPeriodEnd: NOW }],
    ] as const)('a %s paid plan gets no exemption: it runs as Free, with Free hours', async (_name, over) => {
        const { deps } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }),
            subs: [subscription({ sku: 'premium_monthly_v3', ...over })], grants: [grant({ amount: BigInt(1800000) })], epochs: overGrant() });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state.planSku).toBe('free_v3');
        expect(paidComputeUnmeteredState(state)).toBe(false);
        expect(paidComputeUnmetered(await billingV2EntitlementReader(() => deps).read(USER))).toBe(false);
        expect(state.summary).not.toMatchObject({ fairUse: { policy: 'unmetered' } });
    });
    it('an unknown account (no subscription) and a paid row without its period receipt are not exempt', async () => {
        const none = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }) });
        expect(paidComputeUnmeteredState(await loadComputeBillingState(none.deps, USER, NOW))).toBe(false);
        const unreceipted = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }), subs: [subscription({ sku: 'premium_monthly_v3' })] });
        expect(paidComputeUnmeteredState(await loadComputeBillingState(unreceipted.deps, USER, NOW))).toBe(false);
        expect(await gateComputerStart({ deps: unreceipted.deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: null, now: NOW }))
            .toEqual({ allowed: false, reason: 'fair_use_paused' });
    });
    it('Free keeps its allowance: exhausted is refused, the summary pauses until the reset, and nothing says unmetered', async () => {
        const { deps, input } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }) });
        // Eight full hours: this account's (legacy) Free allowance, used up.
        input.epochs = Array.from({ length: 8 }, (_, i) => ({ ...epoch(`2026-10-10T0${i}:00:00Z`, `2026-10-10T0${i + 1}:00:00Z`), size: 'free-cf' as const, weight: 1 as const }));
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'cloudflare', instanceType: null, now: NOW }))
            .toEqual({ allowed: false, reason: 'fair_use_paused' });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(paidComputeUnmeteredState(state)).toBe(false);
        expect(state.summary).toMatchObject({ fairUse: { status: 'paused', resetsAt: MONTH.end } });
        expect(state.summary).not.toMatchObject({ fairUse: { policy: 'unmetered' } });
    });
    it('retains paid Standard while an upgrade requires payment and blocks a second computer', async () => {
        const { deps, input } = fixture({ config: readBillingConfig({ BILLING_ENFORCEMENT: '1' }),
            subs: [subscription({ sku: 'standard_monthly_v3' })], grants: [grant({ amount: BigInt(144000) })],
            paymentIssues: [issue({ invoiceKind: 'upgrade', issue: 'requires_action' })] });
        const gate = () => gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: null, now: NOW });
        expect(await gate()).toEqual({ allowed: true });
        input.epochs = [{ ...epoch('2026-10-18T11:00:00Z', '2026-10-18T12:00:00Z'), endedAt: null }];
        expect(await gate()).toEqual({ allowed: false, reason: 'concurrent_limit' });
        input.epochs = [];
        // Round 4 D17: a fresh subscription issue is grace (paid computer usable); 7 days on it is Free, and a
        // Free start with no placement type (a canary) is still refused.
        input.paymentIssues = [issue()];
        expect(await gate()).toEqual({ allowed: true });
        input.paymentIssues = [issue({ stripeEventCreated: new Date(NOW.getTime() - 7 * 86_400_000) })];
        expect(await gate()).toEqual({ allowed: false, reason: 'size_not_allowed' });
    });
});

describe('round 4: grace (D17), dropped plans (D18) and the Free hold on AWS (D16)', () => {
    const DAY = 86_400_000;
    const ago = (ms: number) => new Date(NOW.getTime() - ms);
    // A failed renewal: the period has moved on, its invoice is unpaid, so the period has no receipt yet.
    const renewal = (over: Partial<SubscriptionRow> = {}) => subscription({ sku: 'standard_monthly_v3', status: 'past_due',
        currentPeriodStart: ago(2 * DAY), currentPeriodEnd: new Date(NOW.getTime() + 28 * DAY), ...over });
    const canceled = () => [subscription({ sku: 'premium_monthly_v3', status: 'canceled', stripeSubscriptionId: 'sub_p' }),
        subscription({ sku: 'standard_monthly_v3', status: 'canceled' })];
    const shadow = () => readBillingConfig({ BILLING_TAB_ENABLED: '1' });

    it('v3 past_due inside grace opens AWS at the paid size through the full gate, and the Billing summary still says so', async () => {
        const { deps } = fixture({ config: enforced(), subs: [renewal()], paymentIssues: [issue({ stripeEventCreated: ago(2 * DAY) })] });
        expect(await gate(deps)).toEqual({ allowed: true });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'standard_monthly_v3', planActive: true, delinquent: true, paymentIssue: false,
            provider: 'aws', entitledSize: 'std-2', allowanceStdSeconds: 40 * 3600 });
        expect(state.summary.version === 3 && state.summary.plan).toMatchObject({ status: 'past_due', paymentIssue: 'payment_failed' });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ status: 'active', provider: 'aws', size: 'std-2', paymentIssue: false });
        // Premium in grace keeps its chosen configuration; a refund reversal for the period still wins (D19).
        const premium = fixture({ config: enforced(), subs: [renewal({ sku: 'premium_monthly_v3' })], sizePreference: 'cmp-8',
            paymentIssues: [issue({ stripeEventCreated: ago(DAY) })] });
        expect(await gate(premium.deps, { instanceType: 'm6i.2xlarge' })).toEqual({ allowed: true });
        premium.input.grants = [grant({ periodStart: ago(2 * DAY), periodEnd: new Date(NOW.getTime() + 28 * DAY), amount: BigInt(0) })];
        expect(await gate(premium.deps, { instanceType: 'm6i.2xlarge' })).toEqual({ allowed: false, reason: 'fair_use_paused' });
    });

    // Coordinator decision under founder e713d157: the EXISTING seven-day renewal grace of a previously paid plan gets the
    // same no-monthly-hours policy. The renewal is unpaid, so the period has no receipt: the grace itself is the access.
    // `renewal()` is past_due after a paid period: what Stripe reports for a failed renewal. (A trial's failed first charge
    // is also past_due; trials are not issued yet, and the trial slice must exclude them from grace before they are.)
    it('paid compute policy v1: a previously paid renewal in its seven-day grace (no current receipt) has no hours cutoff', async () => {
        // Two 22 h cmp-8 sessions this (renewal) period, rated to their six-hour caps at weight four: 48 standard-hours,
        // over Standard's 40 h fair use, and no compute grant for the period.
        const used = [epoch('2026-10-16T13:00:00Z', '2026-10-17T11:00:00Z'), epoch('2026-10-17T11:30:00Z', '2026-10-18T09:30:00Z')];
        const { deps, input } = fixture({ config: enforced(), subs: [renewal()], paymentIssues: [issue({ stripeEventCreated: ago(2 * DAY) })], epochs: used });
        expect(input.grants).toEqual([]);
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'standard_monthly_v3', planActive: true, paymentIssue: false, grantPending: false });
        expect(state.usedStdSeconds).toBe(2 * 21_600 * 4); // never clipped at the 40 h allowance
        expect(paidComputeUnmeteredState(state)).toBe(true);
        const record = await billingV2EntitlementReader(() => deps).read(USER);
        expect(record).toMatchObject({ status: 'active', paymentIssue: false });
        expect(paidComputeUnmetered(record)).toBe(true);
        expect(state.summary).toMatchObject({ fairUse: { status: 'ok', policy: 'unmetered' }, plan: { paymentIssue: 'payment_failed' } });
        expect(await gate(deps)).toEqual({ allowed: true });
        // The grace is not extended: on day 7 the plan runs as Free, with Free hours and no exemption.
        input.paymentIssues = [issue({ stripeEventCreated: ago(7 * DAY) })];
        const ended = await loadComputeBillingState(deps, USER, NOW);
        expect(ended.planSku).toBe('free_v3');
        expect(paidComputeUnmeteredState(ended)).toBe(false);
        expect(paidComputeUnmetered(await billingV2EntitlementReader(() => deps).read(USER))).toBe(false);
    });

    it.each(['unpaid', 'incomplete'])('paid compute policy v1: a raw %s plan (no grace, e.g. a never-paid first charge) is not exempt', async status => {
        const { deps } = fixture({ config: enforced(), subs: [renewal({ status })], paymentIssues: [issue()] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state.planSku).toBe('free_v3');
        expect(paidComputeUnmeteredState(state)).toBe(false);
        expect(paidComputeUnmetered(await billingV2EntitlementReader(() => deps).read(USER))).toBe(false);
    });

    it.each([
        ['day 6 (6 d 23 h 59 m)', 7 * DAY - 60_000, true],
        ['day 7 (exactly 7 d)', 7 * DAY, false],
    ] as const)('grace on %s', async (_label, age, inGrace) => {
        const { deps } = fixture({ config: shadow(), subs: [renewal({ currentPeriodStart: ago(8 * DAY) })],
            paymentIssues: [issue({ stripeEventCreated: ago(age) })] });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject(inGrace ? { planSku: 'standard_monthly_v3', provider: 'aws', paymentIssue: false }
            : { planSku: 'free_v3', provider: 'cloudflare', paymentIssue: false, planActive: true, entitledSize: 'free-cf', window: MONTH, sessionMaxSeconds: 3600 });
        const decision = await gate(deps);
        expect(decision).toMatchObject({ allowed: true, shadow: inGrace ? { admit: true, size: 'std-2' } : { admit: true, size: 'std-2', maxRunSeconds: 3600, hold: true } });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject(inGrace
            ? { status: 'active', provider: 'aws' } : { status: 'active', provider: 'cloudflare', planId: 'free_v3' });
    });

    it.each(['unpaid', 'incomplete'])('%s drops to Free at once (no grace)', async status => {
        const { deps } = fixture({ config: enforced(), subs: [renewal({ status })], paymentIssues: [issue()] });
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ planSku: 'free_v3', provider: 'cloudflare', paymentIssue: false });
        expect(await gate(deps, { instanceType: 'm6i.xlarge' })).toEqual({ allowed: false, reason: 'files_on_aws' });
        expect(await gate(deps, { kind: 'cloudflare', instanceType: null })).toEqual({ allowed: true });
    });

    it('D16: an immediate cancel holds the AWS computer at std-2 under Free limits; cmp-4/cmp-8 and a typeless canary are refused', async () => {
        const admit = vi.spyOn(admissionV3, 'admitStart');
        const { deps } = fixture({ config: enforced(), subs: canceled(), epochs: [epoch('2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z')] });
        expect(await gate(deps)).toEqual({ allowed: true });
        expect(admit).toHaveLastReturnedWith({ admit: true, size: 'std-2', maxRunSeconds: 3600, fromPool: false, poolPriority: 0, hold: true,
            deadline: isoSeconds(epochSeconds(NOW) + 3600) });
        expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ sku: 'free_v3', size: 'std-2', hold: true, usedSeconds: 4 * 3600 }));
        expect(await gate(deps, { instanceType: 'm6i.xlarge' })).toEqual({ allowed: false, reason: 'files_on_aws' });
        expect(await gate(deps, { instanceType: 'm6i.2xlarge' })).toEqual({ allowed: false, reason: 'files_on_aws' });
        expect(await gate(deps, { instanceType: null })).toEqual({ allowed: false, reason: 'size_not_allowed' });
        expect(await gate(deps, { kind: 'cloudflare', instanceType: null })).toEqual({ allowed: true });
        // Free fair use still applies to the hold.
        // Legacy Free (no creation date): 8 h; two one-hour cmp-8 sessions are 8 standard-hours.
        const spent = fixture({ config: enforced(), subs: canceled(), epochs: [epoch('2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z'),
            epoch('2026-10-03T00:00:00Z', '2026-10-03T01:00:00Z')] });
        expect(await gate(spent.deps)).toEqual({ allowed: false, reason: 'fair_use_paused' });
    });

    it('ready-epoch trap: decideStart at readiness keeps the hold (deadline = ready + Free remaining, not ready)', async () => {
        const { deps } = fixture({ config: enforced(), subs: canceled(),
            // 4 h + 3 h 50 m of the legacy Free 8 h: 600 seconds left.
            epochs: [epoch('2026-10-02T00:00:00Z', '2026-10-02T01:00:00Z'), epoch('2026-10-03T00:00:00Z', '2026-10-03T00:57:30Z')] });
        const result = await open(deps, { size: 'std-2' });
        expect(result).toMatchObject({ status: 'opened', deadlineAt: isoSeconds(epochSeconds(READY) + 600), decision: { admit: true, hold: true, size: 'std-2' } });
        const fresh = fixture({ config: enforced(), subs: canceled() });
        expect(await open(fresh.deps, { size: 'std-2' })).toMatchObject({ status: 'opened', deadlineAt: isoSeconds(epochSeconds(READY) + 3600),
            decision: { hold: true } });
        // A larger AWS type at readiness is not held: it is recorded due at once.
        const big = fixture({ config: enforced(), subs: canceled() });
        expect(await open(big.deps, { size: 'cmp-8' })).toMatchObject({ deadlineAt: isoSeconds(epochSeconds(READY)), decision: { admit: false } });
    });

    it('cancel at period end keeps the paid computer until the end (plan_ending), then holds it', async () => {
        const { deps, input } = fixture({ config: enforced(), subs: [subscription({ sku: 'premium_monthly_v3', cancelAtPeriodEnd: true })],
            grants: [grant({ amount: BigInt(1_800_000) })], sizePreference: 'cmp-8' });
        expect(await gate(deps, { instanceType: 'm6i.2xlarge' })).toEqual({ allowed: true });
        input.subs = [subscription({ sku: 'premium_monthly_v3', cancelAtPeriodEnd: true, currentPeriodEnd: NOW })];
        expect(await gate(deps, { instanceType: 'm6i.2xlarge' })).toEqual({ allowed: false, reason: 'files_on_aws' });
        expect(await gate(deps, { instanceType: 'm6i.large' })).toEqual({ allowed: true });
    });
});

// Round 6 R2-3: Stripe reports a new paid period active before its invoice receipt (the compute grant) is processed.
// The open in between was refused as fair use used up (or, unenforced, cold-booted as the Free hold).
describe('round 6 R2-3: a paid period whose compute grant has not landed yet', () => {
    const enforced = () => readBillingConfig({ BILLING_ENFORCEMENT: '1' });
    const started = (secondsAgo: number) => subscription({ sku: 'standard_monthly_v3',
        currentPeriodStart: new Date(NOW.getTime() - secondsAgo * 1000), currentPeriodEnd: new Date(NOW.getTime() + 30 * 86_400_000) });
    const gate = (deps: BillingDeps, kind: 'aws-ec2' | 'cloudflare' = 'aws-ec2') =>
        gateComputerStart({ deps, userId: USER, computerId: 'computer_a', kind, instanceType: kind === 'aws-ec2' ? 'm6i.large' : null, now: NOW });

    it.each([[0, true], [120, true], [599, true], [600, false], [8 * 86_400, false]])('%i s after the period start, pending = %s', async (ago, pending) => {
        const { deps } = fixture({ config: enforced(), subs: [started(ago)] });
        expect((await loadComputeBillingState(deps, USER, NOW)).grantPending).toBe(pending);
        expect(await computeGrantPending(USER, () => deps)).toBe(pending);
    });

    it('an AWS open passes the gate to ensure() (which waits) instead of a fair_use_paused refusal; the grant then admits it', async () => {
        const { deps, input } = fixture({ config: enforced(), subs: [started(120)] });
        expect(await gate(deps)).toEqual({ allowed: true });
        // Paid compute policy v1: a renewal whose grant is still landing counts as paid, so the Cloudflare path (no wait
        // of its own) is no longer refused for hours, and the per-person hour cap reads it as exempt.
        expect(paidComputeUnmeteredState(await loadComputeBillingState(deps, USER, NOW))).toBe(true);
        expect(await gate(deps, 'cloudflare')).toEqual({ allowed: true });
        // The entitlement stays unpaid until the grant lands (ensure() reads it as Free, so it must wait).
        const pending = await billingV2EntitlementReader(() => deps).read(USER);
        expect(pending).toMatchObject({ status: 'expired', grantPending: true });
        expect(paidComputeUnmetered(pending)).toBe(true);
        input.grants = [grant({ amount: BigInt(144000), periodStart: new Date(NOW.getTime() - 120_000), periodEnd: new Date(NOW.getTime() + 30 * 86_400_000) })];
        expect((await loadComputeBillingState(deps, USER, NOW)).grantPending).toBe(false);
        expect(await gate(deps)).toEqual({ allowed: true });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ status: 'active', provider: 'aws', size: 'std-2' });
    });

    it.each<[string, Partial<Input>]>([
        ['a revoked grant for the period', { grants: [grant({ kind: 'revoke', amount: BigInt(-144000), periodStart: new Date(NOW.getTime() - 120_000), periodEnd: new Date(NOW.getTime() + 86_400_000) })] }],
        ['a canceled plan (Free)', { subs: [{ ...started(120), status: 'canceled' }] }],
        ['a payment issue (grace has its own allowance)', { paymentIssues: [issue()] }],
        ['Free', { subs: [] }],
    ])('is not pending with %s', async (_name, over) => {
        const { deps } = fixture({ config: enforced(), subs: [started(120)], ...over });
        expect((await loadComputeBillingState(deps, USER, NOW)).grantPending).toBe(false);
    });

    it('metering off or an unreadable state is never pending', async () => {
        const off = fixture({ config: readBillingConfig({}), subs: [started(120)] });
        expect(await computeGrantPending(USER, () => off.deps)).toBe(false);
        expect(off.calls).toEqual([]);
        const broken = fixture({ config: enforced(), subs: [started(120)] });
        broken.deps.store.subscriptionsFor = async () => { throw new Error('db down'); };
        await expect(computeGrantPending(USER, () => broken.deps)).rejects.toThrow('db down');
    });
});

// Product entitlements v1 (producer ezil-os): an operator-assigned plan is real product access through the same readers
// as a paid plan (gate, ready-time epoch, entitlement reader, paid policy, summary), with no Stripe row, receipt or AI
// credits; Stripe paid access always wins; Free is unchanged without a grant.
describe('product entitlements v1: operator-assigned access', () => {
    const DAY = 86_400_000;
    const grantRow = (over: Partial<OperatorEntitlementRow> = {}): OperatorEntitlementRow => ({ ref: 'osg-00000000-0000-4000-8000-000000000001',
        revision: 1, userId: USER, accountPublicId: '10000000-0000-4000-8000-0000000000a1', sku: 'standard_monthly_v3',
        startsAt: new Date(NOW.getTime() - DAY), endsAt: new Date(NOW.getTime() + 30 * DAY), endedAt: null, ...over });
    const enforced = () => readBillingConfig({ BILLING_ENFORCEMENT: '1' });
    // 69 h of 2 vCPU this month: past Standard's 40 h, Free's 5 h and the old per-person cap's scale alike.
    const heavy = () => Array.from({ length: 3 }, (_, i) => ({ ...epoch(`2026-10-1${i + 1}T00:00:00Z`, `2026-10-1${i + 1}T23:00:00Z`), size: 'std-2' as const, weight: 1 as const }));

    it.each([['standard_monthly_v3', 'std-2', 'm6i.large'], ['premium_monthly_v3', 'cmp-8', 'm6i.2xlarge']] as const)(
        'an operator %s grant: paid state, unmetered, no hours cutoff, active entitlement, six-hour sessions', async (sku, size, instanceType) => {
            const { deps, operator, calls } = fixture({ config: enforced(), epochs: heavy(), sizePreference: 'cmp-8' });
            operator.push(grantRow({ sku }));
            const state = await loadComputeBillingState(deps, USER, NOW);
            expect(state).toMatchObject({ planSku: sku, v3: { sku }, planActive: true, paymentIssue: false, subscriptionId: null, provider: 'aws',
                entitledSize: size, sessionMaxSeconds: 21_600, grantPending: false, freeSince: null });
            expect(paidComputeUnmeteredState(state)).toBe(true);
            expect(state.summary).toMatchObject({ fairUse: { status: 'ok', policy: 'unmetered' }, plan: { sku, status: 'active', renewal: null,
                cancelsAt: null, access: { source: 'operator', ref: 'osg-00000000-0000-4000-8000-000000000001', untilRevoked: false } },
                ai: { grant: { amount: 0, per: 'period' } }, actions: { checkout: false, upgrade: false, downgrade: false, cancel: false } });
            expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType, now: NOW })).toEqual({ allowed: true });
            expect(await openComputeEpochAtReady({ deps, userId: USER, computerId: 'new', size, readyAt: NOW, overheadSeconds: 0 }))
                .toMatchObject({ status: 'opened', decision: { admit: true, maxRunSeconds: 21_600 } });
            const record = await billingV2EntitlementReader(() => deps).read(USER);
            expect(record).toMatchObject({ source: 'billing_v2', status: 'active', planId: sku, provider: 'aws', size, paymentIssue: false });
            expect(paidComputeUnmetered(record)).toBe(true);
            // Only reads, plus the session's own epoch: no subscription, grant or credit write (the strict store throws on any other method).
            expect([...new Set(calls.map(c => c.name))].sort()).toEqual(['epochsFor', 'grantsForPeriod', 'openEpoch', 'openEpochFor', 'openPaymentIssues',
                'openPlanChanges', 'operatorEntitlementsFor', 'sizePreference', 'subscriptionsFor', 'userCreatedAt']);
        });

    it('an operator plan never waits for a renewal grant (it has no Stripe period), even at the start of the month', async () => {
        const monthStart = new Date('2026-11-01T00:02:00.000Z');
        const { deps, operator } = fixture({ config: enforced(), now: monthStart });
        deps.now = () => monthStart;
        operator.push(grantRow({ startsAt: new Date('2026-10-20T00:00:00Z') }));
        const state = await loadComputeBillingState(deps, USER, monthStart);
        expect(state).toMatchObject({ planSku: 'standard_monthly_v3', grantPending: false });
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'cloudflare', instanceType: null, now: monthStart })).toEqual({ allowed: true });
    });

    it('until revoked is access with no end; the summary says so', async () => {
        const { deps, operator } = fixture({ config: enforced() });
        operator.push(grantRow({ endsAt: null }));
        expect((await loadComputeBillingState(deps, USER, NOW)).summary).toMatchObject({ plan: { access: { endsAt: null, untilRevoked: true } } });
    });

    it.each([
        ['ended by an operator', { endedAt: new Date(NOW.getTime() - 1000) }],
        ['past its end date', { endsAt: new Date(NOW.getTime() - 1000) }],
        ['not started yet', { startsAt: new Date(NOW.getTime() + 60_000) }],
    ])('a grant %s gives nothing: Free, with Free hours and Free refusals', async (_name, over) => {
        // Eight full Free hours (Free rates each session at its one-hour cap): this account's Free allowance, used up.
        const freeHours = Array.from({ length: 8 }, (_, i) => ({ ...epoch(`2026-10-0${i + 1}T00:00:00Z`, `2026-10-0${i + 1}T01:00:00Z`), size: 'free-cf' as const, weight: 1 as const }));
        const { deps, operator } = fixture({ config: enforced(), epochs: freeHours });
        operator.push(grantRow(over));
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'free_v3', provider: 'cloudflare' });
        expect(paidComputeUnmeteredState(state)).toBe(false);
        expect(state.summary.version === 3 && state.summary.plan).not.toHaveProperty('access');
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'cloudflare', instanceType: null, now: NOW }))
            .toEqual({ allowed: false, reason: 'fair_use_paused' });
    });

    it('Stripe paid access wins: the operator grant is ignored while a paid subscription covers the account', async () => {
        const { deps, operator } = fixture({ config: enforced(), subs: [subscription({ sku: 'premium_monthly_v3' })], grants: [grant({ amount: BigInt(1_800_000) })] });
        operator.push(grantRow({ sku: 'standard_monthly_v3' }));
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'premium_monthly_v3', subscriptionId: 'sub_a' });
        expect(state.summary.version === 3 && state.summary.plan).not.toHaveProperty('access');
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ planId: 'premium_monthly_v3' });
    });

    it('a Stripe plan past its grace (Free) lets the operator grant decide', async () => {
        const { deps, operator } = fixture({ config: enforced(), subs: [subscription({ sku: 'premium_monthly_v3', status: 'past_due' })],
            paymentIssues: [issue({ stripeEventCreated: new Date(NOW.getTime() - 8 * DAY) })] });
        operator.push(grantRow());
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ planSku: 'standard_monthly_v3', subscriptionId: null });
    });

    it('without a grant nothing changes: Free stays Free, with its quota', async () => {
        const { deps } = fixture({ config: enforced() });
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'free_v3', allowanceStdSeconds: expect.any(Number) });
        expect(paidComputeUnmeteredState(state)).toBe(false);
        expect(state.summary.version === 3 && state.summary.plan).not.toHaveProperty('access');
    });
});


// Explicit access override (Notion 4117021e…): the override decides the effective tier over Stripe paid access, through the
// same readers (gate, ready-time epoch, entitlement reader, summary); Stripe rows, receipts and AI credits are only read.
describe('explicit access override: effective tier through the compute readers', () => {
    const DAY = 86_400_000;
    const overrideRow = (over: Partial<AccessRow> = {}): AccessRow => ({ ref: 'osg-00000000-0000-4000-8000-0000000000bb', revision: 1, userId: USER,
        accountPublicId: '10000000-0000-4000-8000-0000000000a1', sku: 'free_v3', startsAt: new Date('2026-10-17T00:00:00Z'),
        endsAt: new Date(NOW.getTime() + 30 * DAY), endedAt: null, accessOverride: true, ...over });
    const enforced = () => readBillingConfig({ BILLING_ENFORCEMENT: '1' });
    const premiumPayer = () => fixture({ config: enforced(), subs: [subscription({ sku: 'premium_monthly_v3' })],
        grants: [grant({ amount: BigInt(1_800_000) })], sizePreference: 'cmp-8' });

    it('a Free override over a paying Premium subscriber: Free state, Free limits, Free since its start; AWS opens only as the D16 hold', async () => {
        const { deps, operator, calls } = premiumPayer();
        operator.push(overrideRow());
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'free_v3', v3: { sku: 'free_v3' }, provider: 'cloudflare', entitledSize: 'free-cf', subscriptionId: null,
            sessionMaxSeconds: CATALOG_V3.free_v3.sessionMaxSeconds, paymentIssue: false, grantPending: false, freeSince: '2026-10-17T00:00:00Z' });
        expect(paidComputeUnmeteredState(state)).toBe(false);
        expect(state.summary.version === 3 && state.summary.plan).toMatchObject({ sku: 'free_v3', access: { source: 'operator', override: true } });
        // The held Premium-size computer stays closed; the D16 hold size opens under Free; Cloudflare opens.
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'held', kind: 'aws-ec2', instanceType: 'm6i.2xlarge', now: NOW }))
            .toEqual({ allowed: false, reason: 'files_on_aws' });
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'cloudflare', instanceType: null, now: NOW })).toEqual({ allowed: true });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ planId: 'free_v3', provider: 'cloudflare', size: 'free-cf' });
        // Reads only: no Stripe, grant or credit write (the strict store throws on any other method).
        expect(calls.every(c => /^(epochsFor|grantsForPeriod|openEpochFor|openPaymentIssues|openPlanChanges|operatorEntitlementsFor|sizePreference|subscriptionsFor|userCreatedAt)$/.test(c.name))).toBe(true);
    });

    it('positive control: the same subscriber without the override is Premium on AWS', async () => {
        const { deps } = premiumPayer();
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ planSku: 'premium_monthly_v3', provider: 'aws', entitledSize: 'cmp-8', freeSince: null });
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'held', kind: 'aws-ec2', instanceType: 'm6i.2xlarge', now: NOW })).toEqual({ allowed: true });
    });

    it('a Standard override over a Premium payer: Standard size on AWS at the next start (no cmp-8 machine choice), unmetered', async () => {
        const { deps, operator } = premiumPayer();
        operator.push(overrideRow({ sku: 'standard_monthly_v3' }));
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'standard_monthly_v3', provider: 'aws', entitledSize: 'std-2', subscriptionId: null, freeSince: null });
        expect(paidComputeUnmeteredState(state)).toBe(true);
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ planId: 'standard_monthly_v3', status: 'active', size: 'std-2' });
    });

    it('a Premium override over Free decides like a paid plan; it beats an ordinary Standard grant', async () => {
        const { deps, operator } = fixture({ config: enforced(), sizePreference: 'cmp-8' });
        operator.push({ ...overrideRow({ sku: 'standard_monthly_v3' }), accessOverride: undefined, ref: 'osg-00000000-0000-4000-8000-000000000001' },
            overrideRow({ sku: 'premium_monthly_v3' }));
        expect(await loadComputeBillingState(deps, USER, NOW)).toMatchObject({ planSku: 'premium_monthly_v3', provider: 'aws', entitledSize: 'cmp-8' });
    });

    it.each([
        ['ended by an operator', { endedAt: new Date(NOW.getTime() - 1000) }],
        ['past its end', { endsAt: new Date(NOW.getTime() - 1000) }],
    ])('a Free override %s: the Stripe Premium plan returns at once', async (_name, over) => {
        const { deps, operator } = premiumPayer();
        operator.push(overrideRow(over));
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'premium_monthly_v3', provider: 'aws', subscriptionId: 'sub_a', freeSince: null });
        expect(state.summary.version === 3 && state.summary.plan).not.toHaveProperty('access');
    });
});

// Premium benefits on Standard billing (staging switch): an activation lifts a paying Standard subscriber's access to
// Premium through the same readers; the Stripe subscription, receipts and the standing are only read, never changed.
describe('premium benefits: Premium access through the compute readers', () => {
    const activation = { id: '11111111-1111-4111-8111-111111111111', userId: USER, stripeSubscriptionId: 'sub_a',
        activatedAt: new Date('2026-10-17T00:00:00Z'), endedAt: null };
    const enforced = () => readBillingConfig({ BILLING_ENFORCEMENT: '1' });
    const standardPayer = () => fixture({ config: enforced(), subs: [subscription({ sku: 'standard_monthly_v3', firstPaidAt: new Date(START) })],
        grants: [grant({ amount: BigInt(CATALOG_V3.standard_monthly_v3.fairUseSeconds) })], sizePreference: 'cmp-8' });

    it('an activation: Premium machine choice and planId on the Standard subscription, its window and paid standing', async () => {
        const { deps, operator, calls } = standardPayer();
        const { benefitAccessRow } = await import('../v3/premium-benefits');
        operator.push(benefitAccessRow(activation));
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'premium_monthly_v3', provider: 'aws', entitledSize: 'cmp-8', subscriptionId: 'sub_a',
            window: { start: START, end: END }, freeSince: null, paymentIssue: false,
            allowanceStdSeconds: CATALOG_V3.premium_monthly_v3.fairUseSeconds });
        expect(paidComputeUnmeteredState(state)).toBe(true);
        expect(await gateComputerStart({ deps, userId: USER, computerId: 'new', kind: 'aws-ec2', instanceType: 'm6i.2xlarge', now: NOW })).toEqual({ allowed: true });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ planId: 'premium_monthly_v3', status: 'active', size: 'cmp-8' });
        expect(state.summary.version === 3 && state.summary.plan).not.toHaveProperty('access');
        expect(calls.every(c => /^(epochsFor|grantsForPeriod|openEpochFor|openPaymentIssues|openPlanChanges|operatorEntitlementsFor|sizePreference|subscriptionsFor|userCreatedAt)$/.test(c.name))).toBe(true);
    });

    it('positive control: the same subscriber without an activation (switch off) is Standard: std-2 only, Standard planId', async () => {
        const { deps } = standardPayer();
        const state = await loadComputeBillingState(deps, USER, NOW);
        expect(state).toMatchObject({ planSku: 'standard_monthly_v3', entitledSize: 'std-2', subscriptionId: 'sub_a',
            allowanceStdSeconds: CATALOG_V3.standard_monthly_v3.fairUseSeconds });
        expect(await billingV2EntitlementReader(() => deps).read(USER)).toMatchObject({ planId: 'standard_monthly_v3', size: 'std-2' });
    });

    it('the AI model list follows the Stripe plan (overrides and benefits decide compute only)', async () => {
        const { deps, operator } = standardPayer();
        const { benefitAccessRow } = await import('../v3/premium-benefits');
        operator.push(benefitAccessRow(activation));
        expect((await loadComputeBillingState(deps, USER, NOW, { accessOverrides: false })).planSku).toBe('standard_monthly_v3');
    });

    it('an activation for another subscription, or after the Standard plan dropped, lifts nothing', async () => {
        const { deps, operator } = standardPayer();
        const { benefitAccessRow } = await import('../v3/premium-benefits');
        operator.push(benefitAccessRow({ ...activation, stripeSubscriptionId: 'sub_other' }));
        expect((await loadComputeBillingState(deps, USER, NOW)).planSku).toBe('standard_monthly_v3');
        const dropped = fixture({ config: enforced(), subs: [subscription({ sku: 'standard_monthly_v3', status: 'unpaid', firstPaidAt: new Date(START) })] });
        dropped.operator.push(benefitAccessRow(activation));
        expect((await loadComputeBillingState(dropped.deps, USER, NOW)).planSku).toBe('free_v3');
    });
});
