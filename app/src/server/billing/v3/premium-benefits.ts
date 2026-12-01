/**
 * Premium benefits on Standard billing (staging only; plan pasted-content-id-e922). A paying Standard subscriber activates
 * Premium access and Premium's AI credit allowance at the Standard price: no Stripe price swap, proration or invoice.
 *
 * - The switch: `premiumBenefitsActive(config)` (config.ts), the flag AND a test-mode Stripe key. While it is off the
 *   billing store returns no benefit rows, so no reader sees a benefit and every account is exactly as before.
 * - The rule (`benefitInEffect`): an un-ended activation bound to the Stripe-only plan's own subscription, while that plan
 *   is Standard v3 with Stripe paid access (paid, renewal grace, ending at period end). An explicit operator override
 *   still decides first; a cancelled, unpaid or replaced subscription ends the benefit with it.
 * - The plan (`liftBenefitPlan`): the Stripe plan itself (window, family, subscription, renewal, status) with Premium's
 *   access offer, so dunning, plan-ending and usage windows stay Stripe's and only access is lifted.
 * - Credits (`benefitCreditDelta`): Premium's period credits less Standard's, from the catalog, once per paid Standard
 *   period (anchored on that period's Standard `plan_period` grant), never for a grace or unpaid renewal.
 */
import type { SubscriptionRow } from '../meters';
import type { GrantRow } from '../ports';
import type { ResolvedPlanV3 } from './catalog';
import { CATALOG_V3 } from './contract';
import type { OperatorEntitlementRow } from './operator-access';

export const BENEFIT_BILLING_SKU = 'standard_monthly_v3' as const;
export const BENEFIT_ACCESS_SKU = 'premium_monthly_v3' as const;
const BENEFIT_REF_PREFIX = 'pba-';

/** One row of `ezil_premium_benefit_activations` (docs/billing/sql/premium_benefits_staging.sql.txt). */
export interface PremiumBenefitActivation {
    id: string;
    userId: string;
    stripeSubscriptionId: string;
    activatedAt: Date;
    /** null while the activation stands; set when it is ended (not used by the staging lane yet). */
    endedAt: Date | null;
}

/** The access row the billing store adds for an activation: shaped like an override, decided only by the benefit rule. */
export function benefitAccessRow(activation: PremiumBenefitActivation): OperatorEntitlementRow {
    return {
        ref: `${BENEFIT_REF_PREFIX}${activation.id}`, revision: 1, userId: activation.userId, accountPublicId: '',
        sku: BENEFIT_ACCESS_SKU, startsAt: activation.activatedAt, endsAt: null, endedAt: activation.endedAt,
        accessOverride: true, benefit: { stripeSubscriptionId: activation.stripeSubscriptionId, activationId: activation.id },
    };
}

/** True for a Stripe subscription id (`sub_…`); an operator-granted subscription row (`op_…`) never carries a benefit. */
const stripeSubscription = (id: string | null | undefined): id is string => typeof id === 'string' && id.startsWith('sub_');

/** The benefit row that lifts this account now, or null. Pure: the caller supplies the Stripe-only facts. */
export function benefitInEffect(input: { rows: readonly OperatorEntitlementRow[] | null | undefined; stripePaidAccess: boolean;
    stripePlan: { sku: string; subscriptionId: string | null } | null }): OperatorEntitlementRow | null {
    const plan = input.stripePlan;
    if (!input.stripePaidAccess || !plan || plan.sku !== BENEFIT_BILLING_SKU || !stripeSubscription(plan.subscriptionId)) return null;
    return (input.rows ?? []).filter(row => row.benefit?.stripeSubscriptionId === plan.subscriptionId && row.endedAt === null
        && row.sku === BENEFIT_ACCESS_SKU)
        .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || (a.ref < b.ref ? -1 : 1))[0] ?? null;
}

/** The Stripe plan with Premium's access offer; `benefit` names the activation, `sku`/`offer` are the access tier. */
export function liftBenefitPlan(stripePlan: ResolvedPlanV3, row: OperatorEntitlementRow): ResolvedPlanV3 {
    if (stripePlan.sku !== BENEFIT_BILLING_SKU || !row.benefit || stripePlan.subscriptionId !== row.benefit.stripeSubscriptionId) {
        return stripePlan;
    }
    const offer = CATALOG_V3[BENEFIT_ACCESS_SKU];
    return { ...stripePlan, sku: BENEFIT_ACCESS_SKU, offer, legacy: null, sessionMaxSeconds: offer.sessionMaxSeconds,
        benefit: { activationId: row.benefit.activationId, activatedAt: row.startsAt, billingSku: BENEFIT_BILLING_SKU } };
}

/** Premium's period AI credits less Standard's (catalog values, never a literal): what the benefit adds per paid period. */
export function benefitCreditDelta(): number {
    return Math.max(0, CATALOG_V3[BENEFIT_ACCESS_SKU].aiCredits.amount - CATALOG_V3[BENEFIT_BILLING_SKU].aiCredits.amount);
}

/** Premium's fair use less Standard's, in standard seconds: added to a funded Standard period while the benefit applies. */
export function benefitFairUseLift(): number {
    return Math.max(0, CATALOG_V3[BENEFIT_ACCESS_SKU].fairUseSeconds - CATALOG_V3[BENEFIT_BILLING_SKU].fairUseSeconds);
}

/**
 * The paid Standard period a benefit credit grant is anchored on: this subscription's positive invoice-sourced `plan_period`
 * compute grant whose period contains `now`, net of its refund/revoke rows. null = the period is not paid (yet), was
 * refunded, or is not Standard's: nothing is granted for it.
 */
export function paidBenefitPeriod(input: { subscriptionId: string; grants: readonly GrantRow[]; now: Date }): { periodStart: Date; periodEnd: Date } | null {
    const at = input.now.getTime();
    const ofSub = input.grants.filter(grant => grant.subscriptionId === input.subscriptionId && grant.meter === 'compute_std_seconds'
        && grant.periodStart !== null && grant.periodEnd !== null);
    const periods = ofSub.filter(grant => grant.kind === 'plan_period' && grant.sourceType === 'invoice' && grant.amount > BigInt(0)
        && grant.periodStart!.getTime() <= at && at < grant.periodEnd!.getTime());
    for (const period of periods.sort((a, b) => b.periodStart!.getTime() - a.periodStart!.getTime())) {
        const net = ofSub.filter(grant => grant.periodStart!.getTime() === period.periodStart!.getTime()
            && grant.periodEnd!.getTime() === period.periodEnd!.getTime())
            .reduce((sum, grant) => sum + grant.amount, BigInt(0));
        if (net > BigInt(0)) return { periodStart: period.periodStart!, periodEnd: period.periodEnd! };
    }
    return null;
}

export type BenefitRefusal = 'switch_off' | 'not_standard' | 'not_active' | 'trial_unpaid' | 'payment_issue' | 'plan_change'
    | 'override' | 'not_stripe';

/**
 * Whether a Standard subscriber may activate now, from the Stripe-only plan and stored facts only (no Stripe call).
 * `active` = an un-ended activation for this subscription already exists (activation is then a no-op).
 */
export function benefitEligibility(input: {
    enabled: boolean;
    stripePlan: Pick<ResolvedPlanV3, 'sku' | 'status' | 'subscriptionId' | 'planActive'>;
    subscription: Pick<SubscriptionRow, 'trialEnd' | 'firstPaidAt'> | undefined;
    paymentIssue: boolean;
    openPlanChange: boolean;
    overrideLive: boolean;
    stripePaidAccess: boolean;
    activations: readonly PremiumBenefitActivation[];
}): { ok: true; active: boolean } | { ok: false; reason: BenefitRefusal } {
    if (!input.enabled) return { ok: false, reason: 'switch_off' };
    const plan = input.stripePlan;
    if (plan.sku !== BENEFIT_BILLING_SKU) return { ok: false, reason: 'not_standard' };
    if (!stripeSubscription(plan.subscriptionId)) return { ok: false, reason: 'not_stripe' };
    if (plan.status !== 'active' || !plan.planActive || !input.stripePaidAccess) return { ok: false, reason: 'not_active' };
    // A trial that never had a positive paid period has no paid Standard price to keep: never a free Premium month.
    if (!input.subscription || input.subscription.firstPaidAt == null) return { ok: false, reason: 'trial_unpaid' };
    if (input.paymentIssue) return { ok: false, reason: 'payment_issue' };
    if (input.openPlanChange) return { ok: false, reason: 'plan_change' };
    if (input.overrideLive) return { ok: false, reason: 'override' };
    const active = input.activations.some(a => a.stripeSubscriptionId === plan.subscriptionId && a.endedAt === null);
    return { ok: true, active };
}
