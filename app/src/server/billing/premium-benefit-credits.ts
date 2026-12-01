/**
 * Premium benefits' AI credits (v3/premium-benefits.ts), through the existing AI credit outbox: one grant of Premium's
 * period credits less Standard's per paid Standard period, keyed by subscription + period start. Every caller (activation,
 * the Billing summary read, the Standard period receipt) enqueues the same event key, so a retry, a repeated activation,
 * a toggle or a second caller in the same period is a duplicate the outbox ignores; a renewal is a new period and key.
 */
import { aiBenefitEntitlement, aiCreditOutboxItem, aiCreditRevokeItem } from './ai-credits';
import type { BillingStore, GrantRow } from './ports';
import { GRANT_METER_COMPUTE } from './v2/contract';
import { planFromSubscriptions } from './v3/catalog';
import { benefitCreditDelta, paidBenefitPeriod, BENEFIT_BILLING_SKU } from './v3/premium-benefits';
import { effectiveAccessFor } from './v3/standing';

type CreditStore = Pick<BillingStore, 'subscriptionsFor' | 'openPaymentIssues' | 'grantsForPeriod' | 'enqueueOutbox'
    | 'operatorEntitlementsFor' | 'premiumBenefitsActive' | 'outboxGrantByKey'>;

export type BenefitCreditOutcome = 'queued' | 'duplicate' | 'not_in_effect' | 'period_unpaid';

/** The benefit grant's outbox event key for one subscription period. */
export function benefitGrantEventKey(input: { userId: string; subscriptionId: string; periodStart: Date; periodEnd: Date }): string {
    return aiCreditOutboxItem(input.userId, aiBenefitEntitlement({ ...input, credits: benefitCreditDelta() }), 'grant', null).eventKey;
}

/** The paid Standard period the benefit would fund now for this subscription (the compute grants of its window). */
async function currentPaidPeriod(store: CreditStore, userId: string, subscriptionId: string, now: Date) {
    const subs = await store.subscriptionsFor(userId);
    const plan = planFromSubscriptions({ subs, now, userCreatedAt: null });
    if (plan.subscriptionId !== subscriptionId || plan.sku !== BENEFIT_BILLING_SKU) return null;
    const grants: GrantRow[] = await store.grantsForPeriod(userId, { start: new Date(plan.window.start), end: new Date(plan.window.end) },
        [GRANT_METER_COMPUTE]);
    return paidBenefitPeriod({ subscriptionId, grants, now });
}

/**
 * Enqueue this period's benefit credits when the benefit decides the account's access now and the Standard period is
 * paid (its invoice receipt processed). Nothing while the switch is off, in grace without a paid receipt, or after a refund.
 */
export async function enqueuePremiumBenefitCredits(store: CreditStore, userId: string, now: Date): Promise<BenefitCreditOutcome> {
    if (!store.premiumBenefitsActive || !store.operatorEntitlementsFor) return 'not_in_effect';
    const [subs, issues, rows] = await Promise.all([store.subscriptionsFor(userId), store.openPaymentIssues(userId), store.operatorEntitlementsFor(userId)]);
    const access = effectiveAccessFor({ subscriptions: subs, paymentIssues: issues, grants: rows, now });
    const subscriptionId = access.source === 'benefit' ? access.row?.benefit?.stripeSubscriptionId : undefined;
    if (!subscriptionId) return 'not_in_effect';
    const period = await currentPaidPeriod(store, userId, subscriptionId, now);
    if (!period) return 'period_unpaid';
    const entitlement = aiBenefitEntitlement({ userId, subscriptionId, ...period, credits: benefitCreditDelta() });
    return store.enqueueOutbox(aiCreditOutboxItem(userId, entitlement, 'grant', null));
}

/** Whether this subscription's current paid period already holds a benefit grant (even with the switch off since). */
export async function benefitGrantInCurrentPeriod(store: CreditStore, userId: string, subscriptionId: string, now: Date): Promise<boolean> {
    if (!store.outboxGrantByKey) return false;
    const period = await currentPaidPeriod(store, userId, subscriptionId, now);
    return period !== null && await store.outboxGrantByKey(benefitGrantEventKey({ userId, subscriptionId, ...period })) !== null;
}

/**
 * A full refund reversed this Standard `plan_period` grant: revoke the same period's benefit credits too, if any were
 * granted (keyed by the refund, so a redelivery is a duplicate). Independent of the switch: the grant exists regardless.
 */
export async function revokeBenefitCreditsForRefund(store: CreditStore, input: { userId: string; refundId: string;
    originals: readonly Pick<GrantRow, 'kind' | 'meter' | 'subscriptionId' | 'periodStart' | 'periodEnd'>[] }): Promise<number> {
    if (!store.outboxGrantByKey) return 0;
    let revoked = 0;
    for (const original of input.originals) {
        if (original.kind !== 'plan_period' || original.meter !== GRANT_METER_COMPUTE || !original.subscriptionId
            || !original.periodStart || !original.periodEnd) continue;
        const grant = await store.outboxGrantByKey(benefitGrantEventKey({ userId: input.userId, subscriptionId: original.subscriptionId,
            periodStart: original.periodStart, periodEnd: original.periodEnd }));
        if (!grant) continue;
        if (await store.enqueueOutbox(aiCreditRevokeItem(grant, { type: 'refund', id: input.refundId })) === 'queued') revoked++;
    }
    return revoked;
}
