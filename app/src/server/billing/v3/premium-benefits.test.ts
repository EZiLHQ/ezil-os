import { describe, expect, it } from 'vitest';
import { offeredPack } from '../stripe/packs.test-support';
import { premiumBenefitsActive, readBillingConfig } from '../config';
import type { SubscriptionRow } from '../meters';
import type { GrantRow } from '../ports';
import { aiBenefitEntitlement, parseAiBenefitEntitlement, parseAiUpgradeEntitlement } from '../ai-credits';
import { CATALOG_V3 } from './contract';
import { planFromSubscriptions } from './catalog';
import { fairUseAllowance } from './funding';
import { withoutAccessOverrides, type AccessRow } from './effective-access';
import { operatorGrantInEffect, operatorOverrideInEffect } from './operator-access';
import {
    benefitAccessRow, benefitCreditDelta, benefitEligibility, benefitInEffect, paidBenefitPeriod, type PremiumBenefitActivation,
} from './premium-benefits';
import { deriveStanding, effectiveAccessFor, type StandingIssue } from './standing';
import { aiAccountSummaryV3, buildSummaryV3 } from './summary';

const DAY = 86_400_000;
const now = new Date('2026-12-01T12:00:00Z');
const start = new Date('2026-11-20T00:00:00Z'), end = new Date('2026-12-20T00:00:00Z');
const SUB = 'sub_standard';
const sub = (over: Partial<SubscriptionRow> = {}): SubscriptionRow => ({ stripeSubscriptionId: SUB, status: 'active', sku: 'standard_monthly_v3',
    currentPeriodStart: start, currentPeriodEnd: end, cancelAtPeriodEnd: false, firstPaidAt: start, ...over });
const activation = (over: Partial<PremiumBenefitActivation> = {}): PremiumBenefitActivation => ({ id: '11111111-1111-4111-8111-111111111111',
    userId: 'u', stripeSubscriptionId: SUB, activatedAt: new Date(now.getTime() - DAY), endedAt: null, ...over });
const benefitRow = (over: Partial<PremiumBenefitActivation> = {}) => benefitAccessRow(activation(over));
const override = (over: Partial<AccessRow> = {}): AccessRow => ({ ref: 'osg-00000000-0000-4000-8000-0000000000bb', revision: 1, userId: 'u',
    accountPublicId: '10000000-0000-4000-8000-0000000000a1', sku: 'standard_monthly_v3', startsAt: new Date(now.getTime() - DAY),
    endsAt: null, endedAt: null, accessOverride: true, ...over });
const issue = (daysAgo: number): StandingIssue => ({ subscriptionId: SUB, invoiceKind: 'subscription', issue: 'payment_failed',
    resolvedAt: null, stripeEventCreated: new Date(now.getTime() - daysAgo * DAY) });
const grant = (over: Partial<GrantRow> = {}): GrantRow => ({ id: 'g', userId: 'u', subscriptionId: SUB, kind: 'plan_period', meter: 'compute_std_seconds',
    amount: BigInt(CATALOG_V3.standard_monthly_v3.fairUseSeconds), periodStart: start, periodEnd: end, sourceType: 'invoice', sourceId: 'in_1',
    createdAt: start, ...over });
const access = (subscriptions: SubscriptionRow[], grants: AccessRow[], paymentIssues: StandingIssue[] = []) =>
    effectiveAccessFor({ subscriptions, paymentIssues, grants, now });

describe('premium benefits: the switch is staging-only', () => {
    it('needs the flag AND a test-mode key; a live key never activates it', () => {
        expect(premiumBenefitsActive(readBillingConfig({ BILLING_PREMIUM_BENEFITS: '1', STRIPE_SECRET: 'sk_test_x' }))).toBe(true);
        expect(premiumBenefitsActive(readBillingConfig({ BILLING_PREMIUM_BENEFITS: '1', STRIPE_SECRET: 'sk_live_x' }))).toBe(false);
        expect(premiumBenefitsActive(readBillingConfig({ BILLING_PREMIUM_BENEFITS: '1' }))).toBe(false);
        expect(premiumBenefitsActive(readBillingConfig({ BILLING_PREMIUM_BENEFITS: 'on', STRIPE_SECRET: 'sk_test_x' }))).toBe(false);
        expect(premiumBenefitsActive(readBillingConfig({ STRIPE_SECRET: 'sk_test_x' }))).toBe(false);
    });
});

describe('premium benefits: precedence (override > benefit > Stripe > grant > Free)', () => {
    it('a live activation lifts a paying Standard subscriber, in grace and while ending too', () => {
        const b = benefitRow();
        expect(access([sub()], [b])).toEqual({ source: 'benefit', row: b });
        expect(access([sub({ status: 'past_due' })], [b], [issue(1)])).toEqual({ source: 'benefit', row: b });
        expect(access([sub({ cancelAtPeriodEnd: true })], [b])).toEqual({ source: 'benefit', row: b });
    });

    it.each([
        ['no Stripe paid access (grace over)', [sub({ status: 'past_due' })], [issue(8)]],
        ['unpaid', [sub({ status: 'unpaid' })], []],
        ['canceled', [sub({ status: 'canceled', currentPeriodEnd: new Date(now.getTime() - DAY) })], []],
        ['a Premium payer', [sub({ sku: 'premium_monthly_v3' })], []],
        ['another subscription', [sub({ stripeSubscriptionId: 'sub_other' })], []],
        ['an operator-granted subscription row', [sub({ stripeSubscriptionId: 'op_canary_1' })], []],
        ['Free', [], []],
    ] as const)('never decides for %s', (_name, subs, issues) => {
        const result = access([...subs], [benefitRow()], [...issues]);
        expect(result.source).not.toBe('benefit');
    });

    it('an ended activation decides nothing; an explicit operator override still decides first', () => {
        expect(access([sub()], [benefitRow({ endedAt: now })]).source).toBe('stripe');
        const o = override({ sku: 'free_v3' });
        expect(access([sub()], [benefitRow(), o])).toEqual({ source: 'override', row: o });
    });

    it('a benefit row is never an operator override, an ordinary grant, or a Stripe-only row', () => {
        const b = benefitRow();
        expect(operatorOverrideInEffect([b], now)).toBeNull();
        expect(operatorGrantInEffect([b], now)).toBeNull();
        expect(withoutAccessOverrides([b])).toEqual([]);
        expect(benefitInEffect({ rows: [b], stripePaidAccess: false, stripePlan: { sku: 'standard_monthly_v3', subscriptionId: SUB } })).toBeNull();
    });
});

describe('premium benefits: the plan is the Stripe plan with Premium access', () => {
    const stripe = planFromSubscriptions({ subs: [sub()], now, userCreatedAt: null });
    const lifted = planFromSubscriptions({ subs: [sub()], now, userCreatedAt: null, operator: benefitRow() });

    it('lifts sku/offer/session to Premium and keeps window, family, subscription, status and renewal', () => {
        expect(lifted.sku).toBe('premium_monthly_v3');
        expect(lifted.offer).toBe(CATALOG_V3.premium_monthly_v3);
        expect(lifted.sessionMaxSeconds).toBe(CATALOG_V3.premium_monthly_v3.sessionMaxSeconds);
        expect(lifted.benefit).toMatchObject({ billingSku: 'standard_monthly_v3' });
        for (const key of ['window', 'family', 'subscriptionId', 'status', 'renewsAt', 'cancelsAt', 'planActive'] as const) {
            expect(lifted[key]).toEqual(stripe[key]);
        }
        expect(lifted.operator).toBeUndefined();
    });

    it('the standing stays the Stripe subscription\'s (grace dates, plan ending)', () => {
        for (const [subs, issues] of [[[sub()], []], [[sub({ status: 'past_due' })], [issue(1)]], [[sub({ cancelAtPeriodEnd: true })], []]] as const) {
            const plain = deriveStanding({ subscriptions: [...subs], paymentIssues: [...issues], placementProvider: null, now });
            expect(deriveStanding({ subscriptions: [...subs], paymentIssues: [...issues], placementProvider: null, now, operator: benefitRow() })).toEqual(plain);
        }
    });

    it('fair use: a funded Standard period counts Premium\'s hours; a refunded period stays zero', () => {
        expect(fairUseAllowance(lifted, [grant()])).toBe(CATALOG_V3.premium_monthly_v3.fairUseSeconds);
        expect(fairUseAllowance(stripe, [grant()])).toBe(CATALOG_V3.standard_monthly_v3.fairUseSeconds);
        const refund = grant({ id: 'r', kind: 'revoke', amount: -BigInt(CATALOG_V3.standard_monthly_v3.fairUseSeconds), sourceType: 'refund', sourceId: 're_1' });
        expect(fairUseAllowance(lifted, [grant(), refund])).toBe(0);
    });
});

describe('premium benefits: credits', () => {
    it('the delta is the catalog\'s Premium credits less Standard\'s (no literal)', () => {
        expect(benefitCreditDelta()).toBe(CATALOG_V3.premium_monthly_v3.aiCredits.amount - CATALOG_V3.standard_monthly_v3.aiCredits.amount);
        expect(benefitCreditDelta() + CATALOG_V3.standard_monthly_v3.aiCredits.amount).toBe(CATALOG_V3.premium_monthly_v3.aiCredits.amount);
    });

    it('one id per subscription period: repeats share it, a renewal does not; never parsed as an upgrade', () => {
        const a = aiBenefitEntitlement({ userId: 'u', subscriptionId: SUB, periodStart: start, periodEnd: end, credits: benefitCreditDelta() });
        const b = aiBenefitEntitlement({ userId: 'u', subscriptionId: SUB, periodStart: start, periodEnd: end, credits: benefitCreditDelta() });
        const renewal = aiBenefitEntitlement({ userId: 'u', subscriptionId: SUB, periodStart: end, periodEnd: new Date(end.getTime() + 30 * DAY), credits: benefitCreditDelta() });
        expect(a.entitlementId).toBe(b.entitlementId);
        expect(renewal.entitlementId).not.toBe(a.entitlementId);
        expect(a.entitlementId).toBe(`ezil-os:v1:premium_monthly_v3:${SUB}:${start.toISOString()}:benefit`);
        expect(a.expiresAt).toBe(new Date(end.getTime() + 3 * DAY).toISOString());
        expect(parseAiBenefitEntitlement(a.entitlementId)).toEqual({ subscriptionId: SUB, periodStart: start });
        expect(parseAiUpgradeEntitlement(a.entitlementId)).toBeNull();
        expect(() => aiBenefitEntitlement({ userId: 'u', subscriptionId: SUB, periodStart: start, periodEnd: end, credits: 0 })).toThrow();
    });

    it('anchors only on a paid, unrefunded Standard period containing now', () => {
        expect(paidBenefitPeriod({ subscriptionId: SUB, grants: [grant()], now })).toEqual({ periodStart: start, periodEnd: end });
        expect(paidBenefitPeriod({ subscriptionId: SUB, grants: [], now })).toBeNull();
        expect(paidBenefitPeriod({ subscriptionId: SUB, grants: [grant({ subscriptionId: 'sub_other' })], now })).toBeNull();
        expect(paidBenefitPeriod({ subscriptionId: SUB, grants: [grant({ kind: 'upgrade_prorated' })], now })).toBeNull();
        const refund = grant({ id: 'r', kind: 'revoke', amount: -grant().amount, sourceType: 'refund', sourceId: 're_1' });
        expect(paidBenefitPeriod({ subscriptionId: SUB, grants: [grant(), refund], now })).toBeNull();
        expect(paidBenefitPeriod({ subscriptionId: SUB, grants: [grant()], now: new Date(end.getTime() + 1) })).toBeNull();
    });
});

describe('premium benefits: eligibility (stored facts only)', () => {
    const plan = planFromSubscriptions({ subs: [sub()], now, userCreatedAt: null });
    const base = { enabled: true, stripePlan: plan, subscription: sub(), paymentIssue: false, openPlanChange: false, overrideLive: false,
        stripePaidAccess: true, activations: [] as PremiumBenefitActivation[] };
    it.each([
        ['switch off', { enabled: false }, 'switch_off'],
        ['a never-paid trial', { subscription: sub({ firstPaidAt: null, trialEnd: end }) }, 'trial_unpaid'],
        ['a payment issue', { paymentIssue: true }, 'payment_issue'],
        ['an open plan change', { openPlanChange: true }, 'plan_change'],
        ['a live override', { overrideLive: true }, 'override'],
        ['no paid access', { stripePaidAccess: false }, 'not_active'],
        ['Premium', { stripePlan: planFromSubscriptions({ subs: [sub({ sku: 'premium_monthly_v3' })], now, userCreatedAt: null }) }, 'not_standard'],
        ['Free', { stripePlan: planFromSubscriptions({ subs: [], now, userCreatedAt: null }) }, 'not_standard'],
    ] as const)('refuses %s', (_name, over, reason) => {
        expect(benefitEligibility({ ...base, ...over })).toEqual({ ok: false, reason });
    });
    it('accepts a paying Standard subscriber; a repeat reports active', () => {
        expect(benefitEligibility(base)).toEqual({ ok: true, active: false });
        expect(benefitEligibility({ ...base, activations: [activation()] })).toEqual({ ok: true, active: true });
    });
});

describe('premium benefits: the Billing summary', () => {
    type Input = Parameters<typeof buildSummaryV3>[0];
    const input = (over: Partial<Input> = {}): Input => ({
        config: readBillingConfig({ CHECKOUT_ENABLED: '1', STRIPE_SECRET: 'sk_test_fixture' }), now, userCreatedAt: null,
        subs: [sub()], epochs: [], grants: [grant()], consent: null, planChanges: [], paymentIssues: [], storage: [], sizePreference: null,
        hasCustomer: true, packs: [offeredPack], renewal: { at: end.toISOString(), amountCents: CATALOG_V3.standard_monthly_v3.priceCents }, ...over });

    it('switch off: exactly the Standard summary, no new key', () => {
        const off = buildSummaryV3(input());
        expect(off.premiumBenefits).toBeUndefined();
        expect('activatePremiumBenefits' in off.actions).toBe(false);
        expect(off.actions.upgrade).toBe(true);
        expect(off.plan.sku).toBe('standard_monthly_v3');
    });

    it('eligible: offers the no-charge activation in place of the paid upgrade CTA', () => {
        const s = buildSummaryV3(input({ premiumBenefits: true }));
        expect(s.premiumBenefits).toEqual({ state: 'eligible', activatedAt: null, billingSku: 'standard_monthly_v3',
            priceCents: CATALOG_V3.standard_monthly_v3.priceCents, currency: 'usd', aiCredits: CATALOG_V3.premium_monthly_v3.aiCredits.amount });
        expect(s.actions.activatePremiumBenefits).toBe(true);
        expect(s.actions.upgrade).toBe(false);
        expect(s.plan.sku).toBe('standard_monthly_v3');
    });

    it('active: Premium access and credits; Stripe actions stay the Standard subscription\'s; never an assignment', () => {
        const s = buildSummaryV3(input({ premiumBenefits: true, operatorGrants: [benefitRow()] }));
        expect(s.premiumBenefits?.state).toBe('active');
        expect(s.actions.activatePremiumBenefits).toBe(false);
        expect(s.plan.sku).toBe('premium_monthly_v3');
        expect(s.plan.access).toBeUndefined();
        expect(s.plan.renewal).toEqual({ at: end.toISOString(), amountCents: CATALOG_V3.standard_monthly_v3.priceCents });
        expect(s.computer.machineChoice.map(choice => choice.size)).toEqual(CATALOG_V3.premium_monthly_v3.machineChoice);
        expect(s.ai.grant).toEqual(CATALOG_V3.premium_monthly_v3.aiCredits);
        expect(s.actions).toMatchObject({ upgrade: false, downgrade: false, checkout: false, cancel: true, portal: true });
    });

    it('no offer for a never-paid trial, a Premium payer or a payment issue', () => {
        expect(buildSummaryV3(input({ premiumBenefits: true, subs: [sub({ firstPaidAt: null, trialEnd: end })] })).premiumBenefits).toBeUndefined();
        expect(buildSummaryV3(input({ premiumBenefits: true, subs: [sub({ sku: 'premium_monthly_v3' })] })).premiumBenefits).toBeUndefined();
        const open = { ...issue(1), userId: 'u', stripeInvoiceId: 'in_2', hostedInvoiceUrl: null, updatedAt: now };
        expect(buildSummaryV3(input({ premiumBenefits: true, paymentIssues: [open] })).premiumBenefits).toBeUndefined();
    });

    it('credit buckets: the benefit grant is this period\'s plan credits only while the benefit applies', () => {
        const ent = aiBenefitEntitlement({ userId: 'u', subscriptionId: SUB, periodStart: start, periodEnd: end, credits: benefitCreditDelta() });
        const std = { entitlementId: `ezil-os:v1:standard_monthly_v3:${SUB}:${start.toISOString()}`, credits: CATALOG_V3.standard_monthly_v3.aiCredits.amount,
            expiresAt: new Date(end.getTime() + 3 * DAY).toISOString(), deliveredAt: start.toISOString() };
        const receipts = [std, { entitlementId: ent.entitlementId, credits: ent.credits, expiresAt: ent.expiresAt, deliveredAt: now.toISOString() }];
        const gatewayGrants = receipts.map(r => ({ source: 'entitlement' as const, creditsMicro: (BigInt(r.credits) * BigInt(1_000_000)).toString(),
            remainingMicro: (BigInt(r.credits) * BigInt(1_000_000)).toString(), expiresAt: r.expiresAt, live: true, revokedAt: null }));
        const ai = { receipts, gatewayGrants, balanceMicro: (BigInt(CATALOG_V3.premium_monthly_v3.aiCredits.amount) * BigInt(1_000_000)).toString() };
        const on = buildSummaryV3(input({ premiumBenefits: true, operatorGrants: [benefitRow()], ai }));
        expect(on.ai.included?.granted).toBe(CATALOG_V3.premium_monthly_v3.aiCredits.amount);
        expect(on.ai.pendingFromRenewal).toBeNull();
        const off = buildSummaryV3(input({ ai }));
        expect(off.ai.included?.granted).toBe(CATALOG_V3.standard_monthly_v3.aiCredits.amount);
        expect(off.ai.previous?.remaining).toBe(benefitCreditDelta());
        expect(off.ai.balance).toBe(on.ai.balance);
        const account = aiAccountSummaryV3({ subs: [sub()], userCreatedAt: null, paymentIssues: [], operatorGrants: [benefitRow()],
            enrollment: 'enrolled', now, ai });
        expect(account.account.planBaselineMicro).toBe((BigInt(CATALOG_V3.premium_monthly_v3.aiCredits.amount) * BigInt(1_000_000)).toString());
    });
});
