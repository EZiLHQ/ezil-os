import { describe, expect, it } from 'vitest';
import type { SubscriptionRow } from './meters';
import type { GrantRow, OutboxInsert } from './ports';
import { CATALOG_V3 } from './v3/contract';
import { benefitAccessRow, benefitCreditDelta, type PremiumBenefitActivation } from './v3/premium-benefits';
import { benefitGrantEventKey, benefitGrantInCurrentPeriod, enqueuePremiumBenefitCredits, revokeBenefitCreditsForRefund } from './premium-benefit-credits';

const DAY = 86_400_000;
const p1 = { start: new Date('2026-11-20T00:00:00Z'), end: new Date('2026-12-20T00:00:00Z') };
const p2 = { start: p1.end, end: new Date('2027-01-20T00:00:00Z') };
const SUB = 'sub_standard';

function fakeStore(options: { switchOn: boolean; period: typeof p1; paid?: boolean; refunded?: boolean; status?: SubscriptionRow['status'] }) {
    const outbox = new Map<string, OutboxInsert>();
    const activation: PremiumBenefitActivation = { id: '11111111-1111-4111-8111-111111111111', userId: 'u', stripeSubscriptionId: SUB,
        activatedAt: new Date(p1.start.getTime() + DAY), endedAt: null };
    const sub: SubscriptionRow = { stripeSubscriptionId: SUB, status: options.status ?? 'active', sku: 'standard_monthly_v3',
        currentPeriodStart: options.period.start, currentPeriodEnd: options.period.end, cancelAtPeriodEnd: false, firstPaidAt: p1.start };
    const paid: GrantRow = { id: 'g', userId: 'u', subscriptionId: SUB, kind: 'plan_period', meter: 'compute_std_seconds',
        amount: BigInt(CATALOG_V3.standard_monthly_v3.fairUseSeconds), periodStart: options.period.start, periodEnd: options.period.end,
        sourceType: 'invoice', sourceId: 'in_1', createdAt: options.period.start };
    const grants = options.paid === false ? [] : options.refunded ? [paid, { ...paid, id: 'r', kind: 'revoke' as const, amount: -paid.amount,
        sourceType: 'refund' as const, sourceId: 're_1' }] : [paid];
    return {
        outbox,
        store: {
            premiumBenefitsActive: options.switchOn,
            subscriptionsFor: async () => [sub],
            openPaymentIssues: async () => [],
            grantsForPeriod: async () => grants,
            operatorEntitlementsFor: async () => options.switchOn ? [benefitAccessRow(activation)] : [],
            enqueueOutbox: async (item: OutboxInsert) => {
                if (outbox.has(item.eventKey)) return 'duplicate' as const;
                outbox.set(item.eventKey, item);
                return 'queued' as const;
            },
            outboxGrantByKey: async (key: string) => outbox.get(key) ?? null,
        },
    };
}
const at = (period: typeof p1) => new Date(period.start.getTime() + 5 * DAY);

describe('premium benefit credits: one grant per paid Standard period', () => {
    it('repeats, retries and a second caller in the same period are duplicates of one row', async () => {
        const { store, outbox } = fakeStore({ switchOn: true, period: p1 });
        expect(await enqueuePremiumBenefitCredits(store, 'u', at(p1))).toBe('queued');
        expect(await enqueuePremiumBenefitCredits(store, 'u', at(p1))).toBe('duplicate');
        expect(await enqueuePremiumBenefitCredits(store, 'u', new Date(at(p1).getTime() + DAY))).toBe('duplicate');
        expect(outbox.size).toBe(1);
        const [item] = outbox.values();
        expect(item!.payload).toMatchObject({ credits: benefitCreditDelta(), action: 'grant', invoiceId: null,
            expiresAt: new Date(p1.end.getTime() + 3 * DAY).toISOString() });
    });

    it('toggle: off grants nothing; on again in the same period reuses the same key', async () => {
        const off = fakeStore({ switchOn: false, period: p1 });
        expect(await enqueuePremiumBenefitCredits(off.store, 'u', at(p1))).toBe('not_in_effect');
        expect(off.outbox.size).toBe(0);
        const on = fakeStore({ switchOn: true, period: p1 });
        on.outbox.set(benefitGrantEventKey({ userId: 'u', subscriptionId: SUB, periodStart: p1.start, periodEnd: p1.end }), {} as OutboxInsert);
        expect(await enqueuePremiumBenefitCredits(on.store, 'u', at(p1))).toBe('duplicate');
    });

    it('a renewal is a new period and a new key; an unpaid renewal (grace) or a refunded period gets nothing', async () => {
        const first = fakeStore({ switchOn: true, period: p1 });
        await enqueuePremiumBenefitCredits(first.store, 'u', at(p1));
        const renewed = fakeStore({ switchOn: true, period: p2 });
        for (const [key, item] of first.outbox) renewed.outbox.set(key, item);
        expect(await enqueuePremiumBenefitCredits(renewed.store, 'u', at(p2))).toBe('queued');
        expect(renewed.outbox.size).toBe(2);
        expect(await enqueuePremiumBenefitCredits(fakeStore({ switchOn: true, period: p2, paid: false }).store, 'u', at(p2))).toBe('period_unpaid');
        expect(await enqueuePremiumBenefitCredits(fakeStore({ switchOn: true, period: p1, refunded: true }).store, 'u', at(p1))).toBe('period_unpaid');
        expect(await enqueuePremiumBenefitCredits(fakeStore({ switchOn: true, period: p1, status: 'canceled' }).store, 'u', at(p1))).toBe('not_in_effect');
    });

    it('a refund of the anchoring period revokes its benefit credits once; no benefit grant, no revoke', async () => {
        const { store, outbox } = fakeStore({ switchOn: true, period: p1 });
        await enqueuePremiumBenefitCredits(store, 'u', at(p1));
        expect(await benefitGrantInCurrentPeriod(store, 'u', SUB, at(p1))).toBe(true);
        const originals = [{ kind: 'plan_period' as const, meter: 'compute_std_seconds' as const, subscriptionId: SUB, periodStart: p1.start, periodEnd: p1.end }];
        expect(await revokeBenefitCreditsForRefund(store, { userId: 'u', refundId: 're_1', originals })).toBe(1);
        expect(await revokeBenefitCreditsForRefund(store, { userId: 'u', refundId: 're_1', originals })).toBe(0);
        const revoke = [...outbox.values()].find(item => item.kind === 'ai_revoke');
        expect(revoke?.eventKey).toBe(`${benefitGrantEventKey({ userId: 'u', subscriptionId: SUB, periodStart: p1.start, periodEnd: p1.end }).replace(/:grant$/, '')}:revoke:refund:re_1`);
        const none = fakeStore({ switchOn: true, period: p1 });
        expect(await revokeBenefitCreditsForRefund(none.store, { userId: 'u', refundId: 're_2', originals })).toBe(0);
        expect(await benefitGrantInCurrentPeriod(none.store, 'u', SUB, at(p1))).toBe(false);
    });
});
