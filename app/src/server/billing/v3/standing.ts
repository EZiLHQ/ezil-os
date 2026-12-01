/**
 * Round 4 (plan jaunty-singing-tulip §12 D16-D19): the computer's standing, derived on every read and
 * never stored. Pure: subscriptions, open payment issues, the placement provider and `now` in, the
 * standing out. See docs/billing/STANDING-CONTRACT.md for the state table.
 *
 * - paid: a current paid period with no unresolved subscription payment issue.
 * - grace (D17): a raw `past_due` status or an unresolved subscription invoice issue. The paid
 *   computer stays usable until `graceEndsAt` = min(first issue + 7 days, Stripe's final action).
 *   The final action is an `uncollectible` invoice (its event time), or the status moving to
 *   `canceled`/`unpaid`, which drops at once. With no issue row a past_due anchors on the period start.
 * - plan_ending (D18): cancel_at_period_end inside the period; paid until `planEndsAt`.
 * - files_on_aws / free: on Free (no paid period, an immediate or dunning cancel, raw `unpaid`, a never-paid
 *   `incomplete`, or grace over). `files_on_aws` while any of the user's computers still has an aws-ec2
 *   placement (D16 hold); nothing has moved (the move is Phase B, `computer.move` stays null).
 * - D19: a refund is a negative grant, never a status change, so it never changes the standing.
 * - Explicit access override (effective-access.ts): a live Free override is `free` / `files_on_aws` from its start, over
 *   any Stripe standing; a live Standard/Premium override is `paid`. Ending it returns the standing to the sources below it.
 * - Standard trial (0021): a subscription with a trial that has never had a positive paid period has no renewal to be
 *   in grace for. Its first failed charge drops paid access at once (files kept, nothing moved); a later successful
 *   payment restores it. Grace after a previously paid renewal is unchanged.
 */
import type { SubscriptionRow } from '../meters';
import type { PaymentIssueRow } from '../ports';
import { epochSeconds, isoSeconds } from '../v2/time';
import { planFromSubscriptions } from './catalog';
import type { ComputeStandingV3 } from './contract';
import { effectiveAccess, paidAccessRow, type AccessRow, type EffectiveAccess } from './effective-access';

export const PAYMENT_GRACE_DAYS = 7 as const;
export const PAYMENT_GRACE_SECONDS = PAYMENT_GRACE_DAYS * 86_400;

export type { ComputeStandingV3 };

export interface StandingV3 {
    standing: ComputeStandingV3;
    /** Set in grace: the paid computer is usable while now < graceEndsAt. */
    graceEndsAt: string | null;
    /** Set for a cancel at period end (also during grace): the paid period's end. */
    planEndsAt: string | null;
    /** Where the files are: the user's aws-ec2 placement, else Cloudflare. */
    filesOn: 'aws' | 'cloudflare';
    /** files_on_aws only: when the plan stopped covering the AWS computer; null when not recorded (an immediate cancel). */
    heldSince: string | null;
}

export type StandingIssue = Pick<PaymentIssueRow, 'subscriptionId' | 'invoiceKind' | 'issue' | 'resolvedAt' | 'stripeEventCreated'>;

const PAID_ACCESS: readonly ComputeStandingV3[] = ['paid', 'grace', 'plan_ending'];

/** True when the standing still gives the paid plan's computer (paid, grace or plan_ending). */
export const paidAccess = (standing: ComputeStandingV3): boolean => PAID_ACCESS.includes(standing);

const at = (date: Date) => isoSeconds(epochSeconds(date));

/** A trial subscription that has never been paid (0021 columns; absent on rows that predate them, which are never trials). */
export const neverPaidTrial = (sub: Pick<SubscriptionRow, 'trialEnd' | 'firstPaidAt'>): boolean =>
    sub.trialEnd != null && sub.firstPaidAt == null;

/** Unresolved issues on the subscription's own invoices (upgrade/overage invoices never threaten the plan). */
export function subscriptionIssues(issues: readonly StandingIssue[], subscriptionId: string | null): StandingIssue[] {
    return subscriptionId === null ? [] : issues.filter(issue => issue.subscriptionId === subscriptionId
        && issue.resolvedAt === null && issue.issue !== 'voided' && issue.invoiceKind === 'subscription');
}

/** min(first issue + 7 days, the first uncollectible issue); null when nothing anchors the grace. */
export function graceEndsAt(issues: readonly StandingIssue[], periodStart: Date | null): number | null {
    const times = (list: readonly StandingIssue[]) => list.filter(issue => Number.isFinite(issue.stripeEventCreated.getTime()))
        .map(issue => epochSeconds(issue.stripeEventCreated));
    const first = times(issues).sort((a, b) => a - b)[0];
    const anchor = first ?? (periodStart !== null && Number.isFinite(periodStart.getTime()) ? epochSeconds(periodStart) : undefined);
    if (anchor === undefined) return null;
    const finalAction = times(issues.filter(issue => issue.issue === 'uncollectible')).sort((a, b) => a - b)[0];
    return Math.min(anchor + PAYMENT_GRACE_SECONDS, finalAction ?? Infinity);
}

export function deriveStanding(input: {
    subscriptions: readonly SubscriptionRow[];
    paymentIssues: readonly StandingIssue[];
    /** Any aws-ec2 placement among the user's live computers → 'aws-ec2'; null = unknown or none. */
    placementProvider: 'aws-ec2' | 'cloudflare' | null;
    now: Date;
    /**
     * The operator row that decides the plan (`operatorAccessFor`): a paid grant or override is paid standing with no
     * Stripe dates; an explicit Free override is Free whatever Stripe says (the D16 hold while the files are on AWS).
     */
    operator?: AccessRow | null;
}): StandingV3 {
    // Premium benefits lift access only: the standing (grace, plan ending, drops) stays the Stripe subscription's own.
    if (input.operator?.benefit) return deriveStanding({ ...input, operator: null });
    const filesOn = input.placementProvider === 'aws-ec2' ? 'aws' : 'cloudflare';
    if (input.operator && !paidAccessRow(input.operator)) return { standing: filesOn === 'aws' ? 'files_on_aws' : 'free',
        graceEndsAt: null, planEndsAt: null, filesOn, heldSince: filesOn === 'aws' ? at(input.operator.startsAt) : null };
    if (input.operator) return { standing: 'paid', graceEndsAt: null, planEndsAt: null, filesOn, heldSince: null };
    const now = epochSeconds(input.now);
    // The same subscription precedence as the plan the Billing tab shows.
    const plan = planFromSubscriptions({ subs: [...input.subscriptions], now: input.now, userCreatedAt: null });
    const sub = input.subscriptions.find(row => row.stripeSubscriptionId === plan.subscriptionId);
    const free = (heldSince: string | null): StandingV3 => ({
        standing: filesOn === 'aws' ? 'files_on_aws' : 'free', graceEndsAt: null, planEndsAt: null, filesOn,
        heldSince: filesOn === 'aws' ? heldSince : null,
    });
    if (!sub || plan.subscriptionId === null) return free(lastEndedPeriod(input.subscriptions, now));
    // planStatusFromStripe folds `unpaid` into past_due; D18 drops it at once (Stripe's final action).
    if (sub.status === 'unpaid' || plan.status === 'incomplete') return free(null);
    // A new Stripe period/status is not first-payment proof. Trial access ends at its exact boundary,
    // including while the first invoice or its failure webhook is still arriving. A prior paid receipt
    // (firstPaidAt) keeps genuine renewal pending/grace behavior unchanged.
    if (neverPaidTrial(sub) && sub.trialEnd && now >= epochSeconds(sub.trialEnd)) return free(at(sub.trialEnd));
    const issues = subscriptionIssues(input.paymentIssues, plan.subscriptionId);
    const planEndsAt = plan.status === 'cancels' || sub.cancelAtPeriodEnd ? plan.cancelsAt : null;
    if (sub.status === 'past_due' || issues.length) {
        if (neverPaidTrial(sub)) {
            const first = issues.map(issue => issue.stripeEventCreated).filter(date => Number.isFinite(date.getTime()))
                .sort((a, b) => a.getTime() - b.getTime())[0] ?? sub.currentPeriodStart;
            return free(first && Number.isFinite(first.getTime()) ? at(first) : null);
        }
        const ends = graceEndsAt(issues, sub.status === 'past_due' ? sub.currentPeriodStart : null);
        if (ends !== null && now < ends) return { standing: 'grace', graceEndsAt: isoSeconds(ends), planEndsAt, filesOn, heldSince: null };
        return free(ends === null ? null : isoSeconds(ends));
    }
    if (!plan.planActive) return free(null);
    if (plan.status === 'cancels') return { standing: 'plan_ending', graceEndsAt: null, planEndsAt, filesOn, heldSince: null };
    return { standing: 'paid', graceEndsAt: null, planEndsAt: null, filesOn, heldSince: null };
}

/**
 * When the newest paid subscription's period ended in the past, that end is when Free began (a cancel at
 * period end, or an expired period). An immediate cancel keeps a future period end and records no cancel
 * time on the row, so it is unknown (null), never guessed.
 */
function lastEndedPeriod(subs: readonly SubscriptionRow[], now: number): string | null {
    const ends = subs.map(sub => sub.currentPeriodEnd).filter((end): end is Date => end !== null && Number.isFinite(end.getTime()))
        .sort((a, b) => b.getTime() - a.getTime());
    const newest = ends[0];
    return newest !== undefined && epochSeconds(newest) <= now ? at(newest) : null;
}

type AccessInput = { subscriptions: readonly SubscriptionRow[]; paymentIssues: readonly StandingIssue[];
    grants: readonly AccessRow[] | null | undefined; now: Date };

/**
 * Which source decides this account's effective tier (effective-access.ts): a live explicit override, else Stripe paid
 * access (paid, renewal grace, ending at period end), else an ordinary operator grant in effect, else Free.
 */
export function effectiveAccessFor(input: AccessInput): EffectiveAccess {
    const stripe = deriveStanding({ subscriptions: input.subscriptions, paymentIssues: input.paymentIssues, placementProvider: null, now: input.now });
    // The Stripe-only plan is read only when a benefit row could decide (premium-benefits.ts); otherwise unchanged.
    const stripePlan = input.grants?.some(row => row.benefit)
        ? planFromSubscriptions({ subs: [...input.subscriptions], now: input.now, userCreatedAt: null }) : undefined;
    return effectiveAccess({ grants: input.grants, now: input.now, stripePaidAccess: paidAccess(stripe.standing),
        ...(stripePlan ? { stripePlan: { sku: stripePlan.sku, subscriptionId: stripePlan.subscriptionId } } : {}) });
}

/**
 * Product entitlements v1: the operator row that decides this account's plan, or null (the Stripe-only plan, Free when
 * there is none). A live explicit override always decides; otherwise Stripe paid access wins over an ordinary grant and
 * is never replaced by it. Every reader passes its result to `planFromSubscriptions` and `deriveStanding` as `operator`.
 */
export function operatorAccessFor(input: AccessInput): AccessRow | null {
    if (!input.grants?.length) return null;
    return effectiveAccessFor(input).row;
}

