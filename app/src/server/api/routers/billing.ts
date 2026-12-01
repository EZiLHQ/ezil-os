import { TRPCError } from '@trpc/server';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import { checkoutAvailable } from '@/server/billing/config';
import { aiPackCheckoutEligible, CUSTOM_TOPUP, CUSTOM_TOPUP_SKU, customTopupPack } from '@/server/billing/catalog';
import { hasAiTopupReceipts, type AiTopupReceiptStore } from '@/server/billing/ai-credits';
import { deliverPaidTopup } from '@/server/billing/ai-topup-delivery';
import type { CatalogPack } from '@/server/billing/types';
import { enqueueFreeAiCredits, readAiAccount, readAiAccountEvidence, type BillingSummaryWithAi } from '@/server/billing/ai-balance';
import { lookupAiAccount, missingAiAccountView } from '@/server/billing/ai-credit-outbox-store';
import { readAiUsage } from '@/server/billing/ai-usage';
import { readAiLimits } from '@/server/billing/ai-limits';
import { getBillingDeps } from '@/server/billing/deps';
import type { SubscriptionRow } from '@/server/billing/meters';
import type { BillingDeps, PaymentIssueRow, StripeApi, StripeCheckoutSession } from '@/server/billing/ports';
import { billingReturnOrigin } from '@/server/billing/return-origin';
import { readStripePacks } from '@/server/billing/stripe/packs';
import { BillingProviderError, StripeRequestError } from '@/server/billing/stripe/client';
import { planFromSubscriptions as legacyPlanFromSubscriptions } from '@/server/billing/v2/catalog';
import { operatorGrantedSubscription, planFromSubscriptions, upgradeGrantSeconds } from '@/server/billing/v3/catalog';
import { aiAccountSummaryV3, buildSummaryV3, computePlanV3, DISK_FALLBACK_GIB, type ReverseMoveSummaryInput } from '@/server/billing/v3/summary';
import { deriveStanding, effectiveAccessFor, neverPaidTrial, operatorAccessFor, paidAccess } from '@/server/billing/v3/standing';
import { benefitGrantInCurrentPeriod, enqueuePremiumBenefitCredits } from '@/server/billing/premium-benefit-credits';
import { benefitEligibility, type PremiumBenefitActivation } from '@/server/billing/v3/premium-benefits';
import {
    hasTrials, quoteFresh, TRIAL_CHECKOUT_TTL_SECONDS, TRIAL_SKU, trialEligibility, trialTerms, type TrialFacts, type TrialStore,
} from '@/server/billing/v3/trial';
import { selectTrialOffer, type TrialOfferRefusal, type TrialOfferSelection, type TrialPriceRead } from '@/server/billing/v3/trial-campaigns';
import { buildUsageV3 } from '@/server/billing/v3/usage';
import type { BillingSummaryV3, SelectMachineOutputV3 } from '@/server/billing/v3/contract';
import {
    CATALOG_V2, SIZES, OVERAGE_CENTS_PER_STD_HOUR, OVERAGE_MAX_CAP_CENTS, OVERAGE_TERMS_VERSION,
    type SizeCode,
    type BillingErrorCode, type BillingInvoiceDTO, type CheckoutStartDTO,
    type CheckoutStatusDTO, type ConfirmUpgradeOutput, type PreviewUpgradeOutput, type ScheduleDowngradeOutput,
    type CancelAtPeriodEndOutput, type SetOverageOutput, type SelectSizeOutput,
} from '@/server/billing/v2/contract';
import { buildSummaryV2, hasOveragePaymentFailure, summaryMeters } from '@/server/billing/v2/summary';
import type { ReverseMovePlacementView } from '@/server/lib/compute/provider-reverse';
import { epochSeconds, isoSeconds } from '@/server/billing/v2/time';

import { createTRPCRouter, protectedProcedure } from '../trpc';
import { operatorGrantInEffect } from '@/server/billing/v3/operator-access';
import { accessOverrideInEffect, ordinaryGrants, withoutAccessOverrides, type AccessRow } from '@/server/billing/v3/effective-access';

/**
 * An assigned plan in effect blocks a new Stripe purchase: an ordinary operator grant (the operator ends it first), or a
 * live explicit override, which decides access whatever Stripe sells, so a checkout or trial would pay for nothing.
 */
const assignedPlanInEffect = (grants: readonly AccessRow[], now: Date): boolean =>
    operatorGrantInEffect(ordinaryGrants(grants), now) !== null || accessOverrideInEffect(grants, now) !== null;

/** All router domain failures use the pinned UI vocabulary. */
function billingError(code: BillingErrorCode, trpcCode: TRPCError['code']): TRPCError {
    return new TRPCError({ code: trpcCode, message: code });
}

function configuredStripe(deps: BillingDeps): StripeApi {
    if (!checkoutAvailable(deps.config) || !deps.stripe) {
        throw billingError('billing_not_configured', 'PRECONDITION_FAILED');
    }
    return deps.stripe;
}

async function stripeCall<T>(call: () => Promise<T>, disallowed?: 'upgrade_not_allowed' | 'downgrade_not_allowed'): Promise<T> {
    try {
        return await call();
    } catch (error) {
        if (disallowed && error instanceof BillingProviderError
            && (error.code === 'preview_expired' || error.code === 'invalid_subscription_state')) {
            throw billingError(disallowed, 'PRECONDITION_FAILED');
        }
        console.error('Billing Stripe unavailable');
        throw billingError('stripe_unavailable', 'INTERNAL_SERVER_ERROR');
    }
}

async function currentPlan(deps: BillingDeps, userId: string) {
    const [subs, userCreatedAt, changes] = await Promise.all([
        deps.store.subscriptionsFor(userId), deps.store.userCreatedAt(userId), deps.store.openPlanChanges(userId),
    ]);
    const plan = planFromSubscriptions({ subs, now: deps.now(), userCreatedAt });
    return { plan, subs, userCreatedAt, changes: changes.filter(change => change.subscriptionId === plan.subscriptionId) };
}

/**
 * Product access reads may resolve operator grants; Stripe mutation helpers keep using currentPlan above.
 * `accessOverrides: false`: the plan as before explicit overrides (they decide compute only), for the portal.
 */
async function currentEffectivePlan(deps: BillingDeps, userId: string, options: { accessOverrides?: boolean } = {}) {
    const [current, rows, paymentIssues] = await Promise.all([
        currentPlan(deps, userId), deps.store.operatorEntitlementsFor?.(userId) ?? [], deps.store.openPaymentIssues(userId),
    ]);
    const grants = options.accessOverrides === false ? withoutAccessOverrides(rows) : rows;
    const now = deps.now();
    const operator = operatorAccessFor({ subscriptions: current.subs, paymentIssues, grants, now });
    return planFromSubscriptions({ subs: current.subs, now, userCreatedAt: current.userCreatedAt, operator });
}

function paidSubscription(plan: { subscriptionId: string | null; planActive: boolean }): string {
    if (!plan.subscriptionId || !plan.planActive) throw billingError('not_subscribed', 'PRECONDITION_FAILED');
    return plan.subscriptionId;
}

async function ownedSubscription(deps: BillingDeps, stripe: StripeApi, userId: string, subscriptionId: string,
    disallowed?: 'upgrade_not_allowed' | 'downgrade_not_allowed') {
    // Promotion review: an operator-granted plan has no Stripe subscription to read or change (the summary
    // offers no action for it; this refuses a direct call before any Stripe request or store write).
    if (operatorGrantedSubscription(subscriptionId)) throw billingError(disallowed ?? 'not_subscribed', 'PRECONDITION_FAILED');
    const subscription = await stripeCall(() => stripe.retrieveSubscription(subscriptionId), disallowed);
    const customer = await deps.store.stripeCustomerFor(userId);
    if (subscription.customer !== customer) throw billingError('customer_conflict', 'CONFLICT');
    return subscription;
}

/** The only subscription statuses Stripe never bills again; any other (or an unknown) status is a live subscription. */
const ENDED_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(['canceled', 'incomplete_expired']);

/**
 * Promotion review (double subscription): the local plan lags Stripe until the webhook lands, and every
 * Checkout Session has its own idempotency key, so two windows (or one slow webhook) could each pay for a
 * plan. Before a subscription Checkout for an existing customer: expire that customer's other open
 * subscription-mode sessions (only the new one can then be paid), THEN ask Stripe for a live subscription
 * (one completed before the expiry is listed; one completing during it leaves its session un-expired).
 * `expireCheckoutSession` returns that session's status, so anything but a clean `'expired'` — the
 * `'complete'`/`'gone'` a race produces — is treated as a Stripe failure. Any Stripe failure refuses
 * (`stripe_unavailable`); a live subscription refuses `already_subscribed`. Fail-closed.
 */
async function refuseLiveStripeSubscription(stripe: StripeApi, customerId: string): Promise<void> {
    const subscriptions = await stripeCall(async () => {
        const open = await stripe.listOpenCheckoutSessions(customerId);
        for (const session of open) {
            // Only a clean 'expired' is safe: a session that completed or vanished during the race comes back
            // 'complete'/'gone', so treat it as a Stripe failure and fail closed — the new subscription it
            // created may not be in the list below yet.
            if (session.mode === 'subscription' && await stripe.expireCheckoutSession(session.id) !== 'expired') {
                throw new Error('open subscription Checkout Session could not be expired');
            }
        }
        return stripe.listCustomerSubscriptions(customerId);
    });
    // Decided outside stripeCall, which would turn this refusal into stripe_unavailable.
    if (subscriptions.some(subscription => !ENDED_SUBSCRIPTION_STATUSES.has(subscription.status))) {
        throw billingError('already_subscribed', 'CONFLICT');
    }
}

async function refusePlanChangeDuringOverride(
    deps: BillingDeps, userId: string, code: 'upgrade_not_allowed' | 'downgrade_not_allowed',
) {
    const rows = await deps.store.operatorEntitlementsFor?.(userId);
    if (accessOverrideInEffect(rows, deps.now())) throw billingError(code, 'PRECONDITION_FAILED');
}

/**
 * Premium benefits: no paid Standard → Premium upgrade while the benefit lifts this subscription, nor in a period that
 * already holds the benefit's credits (switched off since): a prorated upgrade would add its credits on top of them.
 * Checked before any Stripe request.
 */
async function refuseUpgradeDuringBenefit(deps: BillingDeps, userId: string, subscriptionId: string, subs: SubscriptionRow[]) {
    const now = deps.now();
    if (deps.store.premiumBenefitsActive) {
        const [rows, paymentIssues] = await Promise.all([deps.store.operatorEntitlementsFor?.(userId) ?? [], deps.store.openPaymentIssues(userId)]);
        if (effectiveAccessFor({ subscriptions: subs, paymentIssues, grants: rows, now }).source === 'benefit') {
            throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
        }
    }
    if (await benefitGrantInCurrentPeriod(deps.store, userId, subscriptionId, now)) throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
}

/** Premium benefits: the Stripe-only facts activation and the chip decide on (stored rows only, no Stripe request). */
async function premiumBenefitFacts(deps: BillingDeps, userId: string, now: Date) {
    const [{ plan, changes, subs }, rows, paymentIssues, activations] = await Promise.all([
        currentPlan(deps, userId), deps.store.operatorEntitlementsFor?.(userId) ?? [], deps.store.openPaymentIssues(userId),
        deps.store.premiumBenefitActivationsFor?.(userId) ?? Promise.resolve([] as PremiumBenefitActivation[]),
    ]);
    const stripe = deriveStanding({ subscriptions: subs, paymentIssues, placementProvider: null, now });
    const issue = paymentIssues.some(row => row.subscriptionId === plan.subscriptionId && row.resolvedAt === null
        && row.issue !== 'voided' && row.invoiceKind === 'subscription') || plan.status === 'past_due';
    const eligibility = benefitEligibility({ enabled: deps.store.premiumBenefitsActive === true, stripePlan: plan,
        subscription: subs.find(sub => sub.stripeSubscriptionId === plan.subscriptionId), paymentIssue: issue,
        openPlanChange: changes.length > 0, overrideLive: accessOverrideInEffect(rows, now) !== null,
        stripePaidAccess: paidAccess(stripe.standing), activations });
    const access = effectiveAccessFor({ subscriptions: subs, paymentIssues, grants: rows, now });
    return { plan, activations, eligibility, access };
}

async function upgradeContext(deps: BillingDeps, stripe: StripeApi, userId: string, toSku: string) {
    if (toSku !== 'premium_monthly_v3') throw billingError('unknown_sku', 'BAD_REQUEST');
    const { plan, changes, subs } = await currentPlan(deps, userId);
    const subscriptionId = paidSubscription(plan);
    if (plan.sku !== 'standard_monthly_v3' || plan.status !== 'active') {
        throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
    }
    // A Standard trial is never upgraded: the $0 proration would make the free month a free Premium month.
    const row = subs.find(sub => sub.stripeSubscriptionId === subscriptionId);
    if (row && neverPaidTrial(row)) throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
    if (changes.some(change => change.kind === 'upgrade')) throw billingError('upgrade_pending', 'CONFLICT');
    if (changes.some(change => change.kind === 'downgrade')) throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
    await refusePlanChangeDuringOverride(deps, userId, 'upgrade_not_allowed');
    await refuseUpgradeDuringBenefit(deps, userId, subscriptionId, subs);
    const subscription = await ownedSubscription(deps, stripe, userId, subscriptionId, 'upgrade_not_allowed');
    if (subscription.scheduleId !== null || subscription.status === 'trialing') throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
    return { plan, subscriptionId };
}

/**
 * Trial refusals carry their own codes (the shell maps `trial_unavailable` / `trial_quote_stale` / `trial_checkout_complete`,
 * and for campaign offers `trial_offer_invalid` (malformed or unknown coupon) / `trial_offer_unavailable` (disabled, expired,
 * public offer off, or bad Stripe terms)).
 */
function trialError(code: 'trial_unavailable' | 'trial_quote_stale' | 'trial_checkout_complete' | TrialOfferRefusal): TRPCError {
    return new TRPCError({ code: code === 'trial_offer_invalid' ? 'BAD_REQUEST'
        : code === 'trial_unavailable' || code === 'trial_offer_unavailable' ? 'PRECONDITION_FAILED' : 'CONFLICT', message: code });
}

/**
 * A trial checkout's Stripe key is fixed per quote. If a deployment's checkout configuration changed since the first
 * attempt (Stripe answers `idempotency_error`), the quote is stale: the client re-quotes, never a different session.
 */
async function trialCheckoutCall<T>(call: () => Promise<T>): Promise<T> {
    try {
        return await call();
    } catch (error) {
        if (error instanceof StripeRequestError && error.type === 'idempotency_error') throw trialError('trial_quote_stale');
        if (error instanceof TRPCError) throw error;
        console.error('Billing Stripe unavailable');
        throw billingError('stripe_unavailable', 'INTERNAL_SERVER_ERROR');
    }
}

/**
 * The Stripe-controlled trial offer for `coupon` (null = none), from a fresh read of the Standard price and Product
 * (v3/trial-campaigns.ts). No reader or a failed read refuses `stripe_unavailable`; an unavailable offer refuses with its
 * own code. Never a fallback offer.
 */
async function trialOfferNow(stripe: StripeApi, coupon: string | null, now: Date, timeoutMs = TRIAL_READ_TIMEOUT_MS): Promise<TrialOfferSelection> {
    let read: TrialPriceRead;
    try { read = await readTrialCampaignsBounded(stripe, timeoutMs); } catch { throw billingError('stripe_unavailable', 'INTERNAL_SERVER_ERROR'); }
    const selected = selectTrialOffer(read, coupon, now);
    if (!selected.ok) throw trialError(selected.code);
    return selected.offer;
}

/** The query, quote and checkout bound; the summary's own (public-only, optional) read is tighter. */
const TRIAL_READ_TIMEOUT_MS = 5_000;
const SUMMARY_TRIAL_READ_TIMEOUT_MS = 750;
/**
 * One campaigns read, bounded: the request is aborted at the deadline, and the race settles at the deadline even if a
 * reader ignores the signal. No reader rejects (fail closed).
 */
async function readTrialCampaignsBounded(stripe: StripeApi, timeoutMs: number): Promise<TrialPriceRead> {
    if (!stripe.readTrialCampaigns) throw new Error('trial_reader_missing');
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([stripe.readTrialCampaigns(controller.signal), new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error('trial_reader_timeout')); }, timeoutMs);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

/** The viewer's trial eligibility from server facts only (auth.users, trial rows, paid history, plan, operator grant). */
async function trialEligibilityFor(store: TrialStore, deps: BillingDeps, userId: string, planFamily: string): Promise<{ facts: TrialFacts;
    decision: ReturnType<typeof trialEligibility> }> {
    const [facts, grants] = await Promise.all([store.trialFacts(userId), deps.store.operatorEntitlementsFor?.(userId) ?? []]);
    return { facts, decision: trialEligibility({ facts, planFamily, operatorPlan: assignedPlanInEffect(grants, deps.now()) }) };
}

/**
 * The summary's trial field describes the PUBLIC offer only (a promoter's offer is `billing.trialOffer`). A paid or
 * ineligible viewer keeps its reason without any Stripe call. An eligible Free viewer gets the offer only when a fresh,
 * 750 ms-bounded read shows the public offer on; public off, bad terms or a provider outage answer null, and never fail
 * the rest of the summary.
 */
async function trialOfferFor(deps: BillingDeps, userId: string, planFamily: string): Promise<BillingSummaryV3['trialOffer']> {
    if (!hasTrials(deps.store) || planFamily !== 'free') return undefined;
    try {
        const { decision } = await trialEligibilityFor(deps.store, deps, userId, planFamily);
        if (!decision.eligible) return { eligible: false, reason: decision.reason };
        if (!deps.stripe || !checkoutAvailable(deps.config)) return null;
        try { await trialOfferNow(deps.stripe, null, deps.now(), SUMMARY_TRIAL_READ_TIMEOUT_MS); } catch { return null; }
        const terms = trialTerms(deps.now());
        return { eligible: true, sku: TRIAL_SKU, endsAt: isoSeconds(epochSeconds(terms.trialEnd)), amountCents: terms.amountCents, currency: 'usd' };
    } catch {
        // Billing stays readable without the trial tables (0021 not applied yet): no offer, never a guessed one.
        console.error('Billing trial offer unavailable');
        return null;
    }
}

/**
 * A superseded trial checkout must not finish after a re-quote: expire it first. A session that already completed
 * means the trial is starting; the quote is kept so the subscription binds to exactly what was disclosed.
 */
async function retireTrialCheckout(stripe: StripeApi, sessionId: string | null): Promise<void> {
    if (!sessionId) return;
    const state = stripe.expireCheckoutSession ? await stripeCall(() => stripe.expireCheckoutSession!(sessionId))
        : (await stripeCall(() => stripe.retrieveCheckoutSession(sessionId))).status;
    if (state === 'complete') throw trialError('trial_checkout_complete');
    if (state === 'open') throw trialError('trial_quote_stale');
}

/**
 * One preset SKU or one whole-dollar custom amount (the catalog's bounds), never both. `expected*` pins the
 * quote the person saw: a catalog that changed since (a coupon ended, a pack repriced) refuses with
 * `quote_changed` instead of charging a different total.
 */
const topupExpected = { expectedTotalCents: z.number().int().min(0).optional(), expectedCredits: z.number().int().min(1).optional() };
const topupInput = z.union([
    z.object({ sku: z.string(), ...topupExpected }).strict(),
    z.object({ customAmountCents: z.number().int().min(CUSTOM_TOPUP.minCents).max(CUSTOM_TOPUP.maxCents).multipleOf(100), ...topupExpected }).strict(),
]);
type TopupInput = z.infer<typeof topupInput>;

/** The offered pack for a top-up input, from the same Stripe catalog checkout uses; custom amounts from the fixed tariff. */
async function topupPackFor(stripe: StripeApi, input: TopupInput): Promise<CatalogPack & { aiCredits: number }> {
    const pack = 'sku' in input ? (await readStripePacks(stripe)).find(pack => pack.sku === input.sku) : customTopupPack(input.customAmountCents);
    if (!aiPackCheckoutEligible(pack)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'unknown_pack' });
    if ((input.expectedTotalCents !== undefined && input.expectedTotalCents !== pack.totalCents)
        || (input.expectedCredits !== undefined && input.expectedCredits !== pack.aiCredits)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'quote_changed' });
    }
    return pack;
}

/** A Checkout session our top-up created: a payment for an offered pack or the custom SKU. */
const topupSku = (sku: string | null) => sku === CUSTOM_TOPUP_SKU || (typeof sku === 'string' && /^ai_pack_[A-Za-z0-9_]+$/.test(sku));

export type TopupFulfillment = 'awaiting_payment' | 'processing' | 'credited' | 'review';

/** Stored receipts split the Gateway balance by bucket; unreadable receipts fall back to the total. */
async function aiReceipts(deps: BillingDeps, userId: string) {
    try {
        return await deps.aiCredits?.receiptsFor?.(userId) ?? null;
    } catch {
        console.warn('[billing.ai] receipts unavailable');
        return null;
    }
}

type PlacementProvider = 'aws-ec2' | 'cloudflare' | null;
type AiMemberLookup = (db: { execute(query: SQL): Promise<unknown> }, userId: string) => Promise<string | null>;
type AiEnrollmentState = BillingSummaryV3['ai']['enrollment'];

/** EZiL ID sign-in page that returns to the desktop; the `needs_ezil_id` CTA. */
export const EZIL_ID_SIGN_IN_URL = '/auth/auth0/login?returnUrl=/os';

/**
 * Round 5 D1: whether this account can receive AI credits, from the Works member row and the stored
 * EZiL ID subject (never the Gateway): a member is `enrolled`; a linked subject without a member is
 * `activating` (the outbox drain enrolls it); otherwise `needs_ezil_id`. A database without the Works
 * member view (enrollment does not apply there) or a lookup failure keeps the `enrolled` default
 * (no false CTA, top-up unchanged); only the failure logs a fixed warning.
 */
async function aiEnrollmentOf(lookup: AiMemberLookup, db: { execute(query: SQL): Promise<unknown> },
    user: { id: string; app_metadata?: Record<string, unknown> | null }): Promise<AiEnrollmentState> {
    try {
        if (await lookup(db, user.id)) return 'enrolled';
    } catch (error) {
        if (!missingAiAccountView(error)) console.warn('[billing.ai] enrollment state unavailable');
        return 'enrolled';
    }
    const sub = user.app_metadata?.auth0_sub;
    return typeof sub === 'string' && sub.length > 0 ? 'activating' : 'needs_ezil_id';
}

/** The EZiL ID link when EZiL ID sign-in is configured (lazy: auth0.ts is server-only). */
async function ezilIdSignInUrl(): Promise<string | null> {
    try {
        const { auth0Enabled } = await import('@/server/auth/auth0');
        return auth0Enabled() ? EZIL_ID_SIGN_IN_URL : null;
    } catch {
        return null;
    }
}

/** Round 5 D3: one aws-ec2 computer's data volume, for its real size. */
export interface AwsVolumeRef { computerId: string; region: string; volumeId: string }
/**
 * Round 4 provider (standing) plus, round 5 D3, the user's aws-ec2 data volumes (real disk size), plus,
 * round 6 (R4-02), the metered size every aws-ec2 placement is on; omitted when there is none, any type is
 * unreadable or unlisted, or they differ.
 */
export interface UserPlacement {
    provider: PlacementProvider; awsVolumes: AwsVolumeRef[]; awsSize?: SizeCode;
    /**
     * Phase B (REVERSE-MOVE-CONTRACT §6.1.1): the live computers this read already lists, each with its provider and, for an
     * aws-ec2 one, the placement record it already reads (null when that read threw, as for the volume). Omitted by
     * injected doubles and with placement reads off: then there is no move computer.
     */
    computers?: { computerId: string; provider: string | null; placement: ReverseMovePlacementView | null }[];
}
type DbReader = { execute(query: SQL): Promise<unknown> };

/**
 * Round 4: where the user's files are, for the computer's standing. Any aws-ec2 placement among the user's
 * LIVE computers counts (a user may have two). Read-only, through the placement module's own readers (only
 * placement.ts names the placement table); provider null with placement reads off, without the placement
 * table (billing-only databases) or on any read error: the summary never fails on it.
 * Round 5 D3: each aws-ec2 placement's {region, volumeId}, from the placement module's full read
 * (owner-checked). That read is separate: when it fails the provider stands and only the volume is missing.
 * Round 6 (R4-02): the same read gives each placement's instance type, metered as the start gate meters it.
 */
export async function userPlacement(db: DbReader, userId: string): Promise<UserPlacement> {
    try {
        const [{ isPlacementReadEnabled, meteredSizeForInstanceType }, { readPlacement, readPlacementProvider }, { computers: computersTable },
            { reversePlacementView }] = await Promise.all([
            import('@/server/lib/compute/aws-config'), import('@/server/lib/compute/placement'), import('@/server/db/schema'),
            import('@/server/lib/compute/provider-reverse')]);
        // Phase B (§6.1.1 rule 4): with placement reads off there are no computer ids, so there is no move computer.
        if (!isPlacementReadEnabled()) return { provider: null, awsVolumes: [], computers: [] };
        const result = await db.execute(sql`/* billing:live-computers */ SELECT ${computersTable.id}::text AS id FROM ${computersTable}
            WHERE ${computersTable.userId} = ${userId}::uuid AND ${computersTable.deletedAt} IS NULL`);
        const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] } | null)?.rows ?? []) as Record<string, unknown>[];
        const ids = rows.map(row => row.id).filter((id): id is string => typeof id === 'string');
        const providers = await Promise.all(ids.map(id => readPlacementProvider(db, id)));
        const provider = providers.includes('aws-ec2') ? 'aws-ec2' : providers.some(p => p !== null) ? 'cloudflare' : null;
        const awsVolumes: AwsVolumeRef[] = [];
        const awsSizes: (SizeCode | null)[] = [];
        // Phase B (§6.1.1): no new placement query; the records read below, for the summary's move computer.
        const computers: NonNullable<UserPlacement['computers']> = ids.map((computerId, index) => ({ computerId: computerId.toLowerCase(),
            provider: providers[index] ?? null,
            placement: providers[index] === 'cloudflare' ? { provider: 'cloudflare' as const, state: null, leaseEpoch: null, lifecycleJobId: null, instanceType: null } : null }));
        for (const [index, id] of ids.entries()) {
            if (providers[index] !== 'aws-ec2') continue;
            try {
                const { record } = await readPlacement(db, id, userId);
                if (record?.provider === 'aws-ec2' && record.region && record.volumeId)
                    awsVolumes.push({ computerId: record.computerId, region: record.region, volumeId: record.volumeId });
                awsSizes.push(record?.provider === 'aws-ec2' ? meteredSizeForInstanceType(record.instanceType) : null);
                computers[index]!.placement = record?.provider === 'aws-ec2' ? reversePlacementView(record) : null;
            } catch {
                console.warn('[billing.summary] volume placement unavailable');
                awsSizes.push(null);
            }
        }
        const awsSize = awsSizes[0] ?? null;
        return { provider, awsVolumes, ...(awsSize !== null && awsSizes.every(size => size === awsSize) ? { awsSize } : {}), computers };
    } catch {
        console.warn('[billing.summary] placement unavailable');
        return { provider: null, awsVolumes: [] };
    }
}

/**
 * Phase B (docs/compute/REVERSE-MOVE-CONTRACT.md §6.1.1): the summary's move computer and its newest reverse row, from the
 * live computers `userPlacement` already read (no new placement query, no new store method). First match wins:
 * 1. the computer whose newest row HOLDS (in flight or `failed_needs_operator`; a holding row is always the newest);
 * 2. else the user's aws-ec2 computer (a Free user holds at most one; with several, the lowest id);
 * 3. else the computer whose newest row is terminal and visible (24 h, DB clock), the most recent: after a commit;
 * 4. else none (no keys' worth of move: `reverseMove` null, `moveOnOpen` and `moveAvailable` false).
 * 🔴 Probes 0012 first: a database without it (production today) gives `undefined`, today's summary exactly. Any read that
 * fails gives `undefined` too: no move action is ever shown from a read that did not complete.
 */
export async function reverseMoveSummaryInput(db: DbReader, placement: UserPlacement, user: { id: string; email?: unknown },
    isOperator: (email: string) => boolean | Promise<boolean>, env: Record<string, string | undefined> = process.env)
    : Promise<ReverseMoveSummaryInput | undefined> {
    const computers = placement.computers;
    if (!computers) return undefined;
    try {
        const [{ createProviderReverseStore, REVERSE_MOVE_HOLDING, reverseMovesTablePresent }, { reverseFounderOwned, reverseMoveVisible },
            { readAwsAdmissionConfig }] = await Promise.all([
            import('@/server/lib/compute/provider-reverse-store'), import('@/server/lib/compute/provider-reverse'), import('@/server/lib/compute/aws-config')]);
        const executor = db as unknown as Parameters<typeof reverseMovesTablePresent>[0];
        if (!(await reverseMovesTablePresent(executor))) return undefined;
        const store = createProviderReverseStore(executor);
        const userId = user.id.toLowerCase();
        const newest = await Promise.all(computers.map(c => store.readByComputer(c.computerId)));
        // Another owner's row (a re-keyed computer) is never this user's move.
        const entries = computers.map((c, i) => ({ ...c, row: newest[i]?.userId === userId ? newest[i]! : null }));
        const holding = entries.find(e => e.row && REVERSE_MOVE_HOLDING.includes(e.row.state));
        const aws = entries.filter(e => e.provider === 'aws-ec2').sort((a, b) => a.computerId < b.computerId ? -1 : a.computerId > b.computerId ? 1 : 0)[0];
        const ended = entries.filter(e => e.row && !REVERSE_MOVE_HOLDING.includes(e.row.state) && reverseMoveVisible(e.row))
            .sort((a, b) => a.row!.ages.stateEntered - b.row!.ages.stateEntered)[0];
        const pick = holding ?? aws ?? ended ?? null;
        const config = readAwsAdmissionConfig(env);
        return {
            tablePresent: true, row: pick?.row ?? null, placement: pick?.placement ?? null,
            awsEnabled: config.enabled, killSwitchOn: config.enabled && config.killSwitch,
            founderOwned: await reverseFounderOwned(user.email, isOperator),
        };
    } catch {
        console.warn('[billing.summary] reverse move unavailable');
        return undefined;
    }
}

/** Round 4 reader kept for its callers: the provider only. */
export async function userPlacementProvider(db: DbReader, userId: string): Promise<PlacementProvider> {
    return (await userPlacement(db, userId)).provider;
}

/** Round 5 D3: a cached volume size lasts at most 5 minutes (a volume only changes size through a grow, Phase B). */
const VOLUME_SIZE_TTL_MS = 5 * 60_000;
/** Bounded: one entry per AWS computer read recently on this instance; the oldest goes first. */
const VOLUME_SIZE_MAX_ENTRIES = 512;
/** The summary never waits on EC2 for longer than this; slower reads fall back to the 50 GiB figure. */
const VOLUME_SIZE_TIMEOUT_MS = 2_000;
/**
 * An unreadable volume (error, throttle, unknown, timeout) is held as unreadable this long, so a throttled
 * EC2 is not re-asked on every summary: DescribeVolumes shares its rate limit with the admission-lock
 * attachment check (aws-ec2.ts), whose failure sends a warm pool adopt down the cold path.
 */
const VOLUME_SIZE_NEGATIVE_TTL_MS = 30_000;

type VolumeDescribe = (region: string, volumeId: string) => Promise<{ sizeGiB?: number } | null>;

/**
 * Round 5 D3: the data volume's real size in GiB (EC2 DescribeVolumes), cached per volume in a bounded map:
 * a size for at most 5 minutes, an unreadable answer (error, missing size, unknown volume, timeout) as null
 * for 30 s. Concurrent reads of one volume share one call, and a call that outlives the timeout still fills
 * the cache when it lands. The caller shows the fallback for null, never a guess.
 */
export function createVolumeSizeReader(describe: VolumeDescribe, options: { now?: () => number; ttlMs?: number;
    negativeTtlMs?: number; maxEntries?: number; timeoutMs?: number } = {}): (volume: AwsVolumeRef) => Promise<number | null> {
    const now = options.now ?? Date.now, ttlMs = Math.min(options.ttlMs ?? VOLUME_SIZE_TTL_MS, VOLUME_SIZE_TTL_MS);
    const negativeTtlMs = Math.min(options.negativeTtlMs ?? VOLUME_SIZE_NEGATIVE_TTL_MS, ttlMs);
    const maxEntries = options.maxEntries ?? VOLUME_SIZE_MAX_ENTRIES, timeoutMs = options.timeoutMs ?? VOLUME_SIZE_TIMEOUT_MS;
    const cache = new Map<string, { sizeGiB: number | null; at: number }>();
    /** One in-flight call per volume; a call stuck past the negative TTL is replaced (bounded with the cache). */
    const pending = new Map<string, { promise: Promise<number | null>; at: number }>();
    const store = (key: string, sizeGiB: number | null) => {
        cache.delete(key);
        while (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
        cache.set(key, { sizeGiB, at: now() });
    };
    return async ({ region, volumeId }) => {
        const key = `${region}:${volumeId}`;
        const hit = cache.get(key);
        if (hit && now() - hit.at <= (hit.sizeGiB === null ? negativeTtlMs : ttlMs)) return hit.sizeGiB;
        let inflight = pending.get(key);
        if (!inflight || now() - inflight.at > negativeTtlMs) {
            const call = { at: now() } as { promise: Promise<number | null>; at: number };
            call.promise = (async () => {
                try {
                    const sizeGiB = (await describe(region, volumeId))?.sizeGiB;
                    return typeof sizeGiB === 'number' && Number.isInteger(sizeGiB) && sizeGiB >= 1 ? sizeGiB : null;
                } catch {
                    return null;
                }
            })().then(sizeGiB => {
                if (pending.get(key) === call) pending.delete(key);
                store(key, sizeGiB);
                return sizeGiB;
            });
            while (!pending.has(key) && pending.size >= maxEntries) pending.delete(pending.keys().next().value!);
            pending.set(key, call);
            inflight = call;
        }
        const call = inflight;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([call.promise, new Promise<null>(resolve => {
                timer = setTimeout(() => {
                    // Still in flight: unreadable for now; the late answer overwrites this when it lands.
                    if (pending.get(key) === call) store(key, null);
                    resolve(null);
                }, timeoutMs);
            })]);
        } finally {
            clearTimeout(timer);
        }
    };
}

/** The app's own EC2 reader (the same collaborators the compute provider uses); nothing with AWS off. */
const defaultVolumeSize = createVolumeSizeReader(async (region, volumeId) => {
    const { sharedAwsSdkCollaborators } = await import('@/server/lib/compute/aws-clients');
    return await sharedAwsSdkCollaborators(process.env).describer?.describeVolume(region, volumeId) ?? null;
});

/**
 * Round 5 D3: the smallest size among `volumes` (never overclaim). An unreadable volume beside a readable one
 * counts as the fallback (it may be a 50 GiB volume); null when none is readable (the summary's fallback).
 */
async function readVolumeGiB(volumes: readonly AwsVolumeRef[], read: (volume: AwsVolumeRef) => Promise<number | null>): Promise<number | null> {
    const sizes = await Promise.all(volumes.map(volume => read(volume).catch(() => null)));
    if (!sizes.some(size => typeof size === 'number')) return null;
    return Math.min(...sizes.map(size => typeof size === 'number' ? size : DISK_FALLBACK_GIB));
}

type StoredEpochs = Awaited<ReturnType<BillingDeps['store']['epochsFor']>>;

/**
 * Round 6 review (dunning into the hold): a paid subscription without paid access rates the computer on Free's
 * calendar month (summary.ts `computePlanV3`), which can start before the unpaid period; the epochs are then
 * re-read from the month's start, as the start gate does (compute-access.ts loadComputeBillingState). An explicit Free
 * override over a Stripe period rates on Free's month the same way; `epochs` were read from the Stripe-only plan's window.
 */
async function computeWindowEpochs(deps: BillingDeps, userId: string, epochs: StoredEpochs, input: {
    subs: SubscriptionRow[]; paymentIssues: PaymentIssueRow[]; now: Date; userCreatedAt: Date | null; operatorGrants: readonly AccessRow[] }): Promise<StoredEpochs> {
    const plan = planFromSubscriptions({ subs: input.subs, now: input.now, userCreatedAt: input.userCreatedAt });
    const operator = operatorAccessFor({ subscriptions: input.subs, paymentIssues: input.paymentIssues, grants: input.operatorGrants, now: input.now });
    const effective = planFromSubscriptions({ subs: input.subs, now: input.now, userCreatedAt: input.userCreatedAt, operator });
    const { standing } = deriveStanding({ subscriptions: input.subs, paymentIssues: input.paymentIssues, placementProvider: null, now: input.now, operator });
    const rated = computePlanV3(effective, standing, { subs: input.subs, now: input.now, userCreatedAt: input.userCreatedAt });
    return Date.parse(rated.window.start) < Date.parse(plan.window.start) ? deps.store.epochsFor(userId, new Date(rated.window.start)) : epochs;
}

/** Injecting the ports keeps session authorization real while tests replace billing effects. */
/** The operator gate reuses the `/admin/telemetry` allow-list (`TELEMETRY_ADMIN_EMAILS`, fail-closed); no new env. */
async function telemetryOperator(email: string | null | undefined): Promise<boolean> {
    const [{ env }, { isTelemetryAdmin }] = await Promise.all([import('@/env'), import('@/server/telemetry/admin')]);
    return isTelemetryAdmin(email, env.TELEMETRY_ADMIN_EMAILS);
}

export function createBillingRouter(getDeps: () => BillingDeps,
    options: { isOperator?: (email: string | null | undefined) => boolean | Promise<boolean>;
        /** Round 4 (provider only); superseded by `placement`, kept for callers that inject it. */
        placementProvider?: (db: DbReader, userId: string) => Promise<PlacementProvider>;
        /** Round 5 D3: provider plus the user's aws-ec2 volumes. */
        placement?: (db: DbReader, userId: string) => Promise<UserPlacement>;
        /** Round 5 D3: a volume's real size in GiB, null when unreadable. */
        volumeGiB?: (volume: AwsVolumeRef) => Promise<number | null>;
        /** Round 5 D1: the AI member public id (default: `lookupAiAccount` on ctx.db, on the funding URL's member contract). */
        aiMember?: AiMemberLookup } = {}) {
    const isOperator = options.isOperator ?? telemetryOperator;
    const aiMember: AiMemberLookup = options.aiMember
        ?? ((db, userId) => lookupAiAccount(db as Parameters<typeof lookupAiAccount>[0], userId, getDeps().config.fundingUrl,
            { strict: true }));
    const legacyPlacement = options.placementProvider;
    const placementOf = options.placement ?? (legacyPlacement
        ? async (db: DbReader, userId: string): Promise<UserPlacement> => ({ provider: await legacyPlacement(db, userId), awsVolumes: [] })
        : userPlacement);
    const volumeSize = options.volumeGiB ?? defaultVolumeSize;
    /** Never throws: an unreadable placement is no provider and no volume (fallback disk). */
    const placementAndVolume = async (db: DbReader, userId: string, computerId?: string) => {
        let placement: UserPlacement;
        try {
            placement = await placementOf(db, userId);
        } catch {
            console.warn('[billing.summary] placement unavailable');
            placement = { provider: null, awsVolumes: [] };
        }
        const volumes = computerId ? placement.awsVolumes.filter(volume => volume.computerId === computerId.toLowerCase()) : placement.awsVolumes;
        // The disk meter counts only live computers' samples (summary.ts `storageDisk`). A read that lists none
        // (failed, placement reads off, or a double without `computers`) counts none: "not measured yet", never a
        // deleted computer's bytes.
        const liveComputers = (placement.computers ?? []).map(({ computerId: id, provider }) => ({ computerId: id, provider }));
        return { provider: placement.provider, volumeGiB: await readVolumeGiB(volumes, volumeSize), awsSize: placement.awsSize ?? null, placement,
            liveComputers };
    };
    return createTRPCRouter({
        usage: protectedProcedure.input(z.object({ computerId: z.string().uuid().optional() }).optional()).query(async ({ ctx, input }) => {
            const deps = getDeps();
            if (!deps.config.tabEnabled) return { enabled: false as const };
            if (input?.computerId && await deps.store.computerOwner(input.computerId) !== ctx.user.id)
                throw new TRPCError({ code: 'NOT_FOUND' });
            const now = deps.now();
            const [subs, userCreatedAt] = await Promise.all([
                deps.store.subscriptionsFor(ctx.user.id), deps.store.userCreatedAt(ctx.user.id),
            ]);
            const plan = planFromSubscriptions({ subs, userCreatedAt, now });
            const window = { start: new Date(plan.window.start), end: new Date(plan.window.end) };
            // Round 6 (R1-07/R1-09): the placement provider and open payment issues give usage the summary's
            // standing, so under the D16 hold both show the held AWS computer and its disk.
            const [periodEpochs, grants, storage, consent, overageInvoices, sizePreference, placement, paymentIssues, operatorGrants] = await Promise.all([
                deps.store.epochsFor(ctx.user.id, window.start),
                deps.store.grantsForPeriod(ctx.user.id, window, summaryMeters(plan.family)),
                deps.store.latestStorageFor(ctx.user.id),
                plan.subscriptionId === null ? null : deps.store.latestConsent(ctx.user.id, plan.subscriptionId),
                deps.store.overageInvoicesFor(ctx.user.id),
                deps.store.sizePreference(ctx.user.id),
                placementAndVolume(ctx.db, ctx.user.id, input?.computerId),
                deps.store.openPaymentIssues(ctx.user.id),
                deps.store.operatorEntitlementsFor?.(ctx.user.id) ?? [],
            ]);
            const epochs = await computeWindowEpochs(deps, ctx.user.id, periodEpochs, { subs, paymentIssues, now, userCreatedAt, operatorGrants });
            return buildUsageV3({ config: deps.config, now, subs, userCreatedAt, epochs, grants, storage,
                consent, overageInvoices, planChanges: [], paymentIssues, sizePreference,
                hasCustomer: false, computerId: input?.computerId, volumeGiB: placement.volumeGiB, placementProvider: placement.provider,
                liveComputers: placement.liveComputers, operatorGrants });
        }),
        summary: protectedProcedure.query(async ({ ctx, signal }): Promise<BillingSummaryWithAi | { enabled: false }> => {
            const deps = getDeps();
            if (!deps.config.tabEnabled) return { enabled: false };
            const aiRead = readAiAccount({ config: deps.config, userId: ctx.user.id, headers: ctx.headers, signal });
            const now = deps.now();
            const [subs, userCreatedAt, planChanges] = await Promise.all([
                deps.store.subscriptionsFor(ctx.user.id),
                deps.store.userCreatedAt(ctx.user.id),
                deps.store.openPlanChanges(ctx.user.id),
            ]);
            const plan = planFromSubscriptions({ subs, now, userCreatedAt });
            const window = { start: new Date(plan.window.start), end: new Date(plan.window.end) };
            const [periodEpochs, grants, consent, paymentIssues, storage, sizePreference, customer, overageInvoices, packs, placement,
                enrollmentState, ezilIdUrl, operatorGrants] = await Promise.all([
                deps.store.epochsFor(ctx.user.id, window.start),
                deps.store.grantsForPeriod(ctx.user.id, window, summaryMeters(plan.family)),
                plan.subscriptionId === null ? null : deps.store.latestConsent(ctx.user.id, plan.subscriptionId),
                deps.store.openPaymentIssues(ctx.user.id),
                deps.store.latestStorageFor(ctx.user.id),
                deps.store.sizePreference(ctx.user.id),
                deps.store.stripeCustomerFor(ctx.user.id),
                deps.store.overageInvoicesFor(ctx.user.id),
                readStripePacks(deps.stripe),
                placementAndVolume(ctx.db, ctx.user.id),
                aiEnrollmentOf(aiMember, ctx.db, ctx.user),
                ezilIdSignInUrl(),
                deps.store.operatorEntitlementsFor?.(ctx.user.id) ?? [],
            ]);
            const epochs = await computeWindowEpochs(deps, ctx.user.id, periodEpochs, { subs, paymentIssues, now, userCreatedAt, operatorGrants });
            // Phase B (§6.1.1): the move computer's reverse row; undefined (today's summary) without 0012 or on any failed read.
            const reverseMove = await reverseMoveSummaryInput(ctx.db, placement.placement, ctx.user,
                email => isOperator(email));
            let renewal = null;
            if (plan.renewsAt && plan.subscriptionId && !operatorGrantedSubscription(plan.subscriptionId) && customer && deps.stripe?.previewRenewal) {
                try {
                    await ownedSubscription(deps, deps.stripe, ctx.user.id, plan.subscriptionId);
                    const next = await deps.stripe.previewRenewal(plan.subscriptionId);
                    renewal = next ? { at: isoSeconds(epochSeconds(next.at)), amountCents: next.amountCents } : null;
                } catch {
                    // Billing remains readable if Stripe cannot preview the next invoice.
                    console.error('Billing renewal preview unavailable');
                }
            }
            await enqueueFreeAiCredits(deps.store, ctx.user.id, plan.sku, now);
            // Premium benefits: this paid period's benefit credits (idempotent per period); Billing stays readable on failure.
            if (deps.store.premiumBenefitsActive) {
                await enqueuePremiumBenefitCredits(deps.store, ctx.user.id, now).catch(() => console.warn('[billing.benefits] credit enqueue unavailable'));
            }
            const [{ gatewayGrants, openHolds, gatewayState, ...ai }, receipts] = await Promise.all([aiRead, aiReceipts(deps, ctx.user.id)]);
            const summary = buildSummaryV3({
                config: deps.config, now, userCreatedAt, subs, epochs, grants, consent, planChanges, paymentIssues,
                storage, sizePreference, hasCustomer: customer !== null, overageInvoices, renewal, packs, stripeAvailable: deps.stripe !== null,
                // `ai.account` (identity-based credits) is read for the authenticated user only, from /v1/me/balance.
                ai: { receipts, gatewayGrants, balanceMicro: ai.balanceMicro, heldMicro: ai.heldMicro, gatewayState, openHolds, userId: ctx.user.id },
                placementProvider: placement.provider,
                volumeGiB: placement.volumeGiB, awsSize: placement.awsSize, liveComputers: placement.liveComputers,
                enrollment: { state: enrollmentState, ezilIdUrl },
                ...(reverseMove ? { reverseMove } : {}),
                operatorGrants,
                trialOffer: await trialOfferFor(deps, ctx.user.id, plan.family),
                premiumBenefits: deps.store.premiumBenefitsActive === true,
            });
            // Round 3: low/exhausted against this period's plan credits (summary.ts aiCreditBuckets), not the catalog total.
            ai.balanceState = summary.ai.state;
            return { ...summary, ai: { ...summary.ai, ...ai,
                // Older consumers cannot describe a pause. They must not call it healthy or exhausted.
                state: ai.spendingState === 'available' ? ai.balanceState : 'unavailable' } };
        }),

        /**
         * `ai.enrollment`, `ai.waiting`, `ai.account` and `ai.delivering` as `summary` sends them, for the Usage poll's balance freshness: database reads
         * and the Gateway's balance and usage page only. No Stripe read, no free-grant enqueue (`summary` and a computer open do that).
         */
        aiAccount: protectedProcedure.query(async ({ ctx, signal }) => {
            const deps = getDeps();
            if (!deps.config.tabEnabled) return { enabled: false as const };
            const now = deps.now();
            const [subs, userCreatedAt, paymentIssues, operatorGrants, enrollment, receipts, gateway] = await Promise.all([
                deps.store.subscriptionsFor(ctx.user.id),
                deps.store.userCreatedAt(ctx.user.id),
                deps.store.openPaymentIssues(ctx.user.id),
                deps.store.operatorEntitlementsFor?.(ctx.user.id) ?? [],
                aiEnrollmentOf(aiMember, ctx.db, ctx.user),
                aiReceipts(deps, ctx.user.id),
                readAiAccountEvidence({ config: deps.config, userId: ctx.user.id, headers: ctx.headers, signal }),
            ]);
            return { enabled: true as const, ...aiAccountSummaryV3({ subs, userCreatedAt, paymentIssues, operatorGrants, enrollment, now,
                ai: { receipts, ...gateway, userId: ctx.user.id } }) };
        }),

        aiUsage: protectedProcedure.input(z.object({
            limit: z.number().int().min(1).max(50).default(20),
            before: z.string().datetime({ offset: true }).optional(),
        }).strict().default({ limit: 20 })).query(async ({ ctx, input, signal }) => {
            const deps = getDeps();
            if (!deps.config.tabEnabled) return { state: 'unavailable' as const, recentUsage: null };
            return readAiUsage({ config: deps.config, userId: ctx.user.id, headers: ctx.headers, signal }, input);
        }),

        aiLimits: protectedProcedure.query(async ({ ctx, signal }) => {
            const deps = getDeps();
            if (!deps.config.tabEnabled) return { state: 'unavailable' as const, limits: null };
            return readAiLimits({ config: deps.config, userId: ctx.user.id, headers: ctx.headers, signal });
        }),

        /**
         * Standard trial: claim this person's trial and fix the exact end (the first $20 charge) that the confirmation
         * discloses. Eligibility is decided here from server facts; the client only echoes the end back to checkout.
         */
        /**
         * The Stripe-controlled trial offer for an optional coupon, read-only: the same fresh verifier as quoteTrial, but no
         * claim, no retire, no store write, no customer and no grant. Combine with the summary's own trial eligibility.
         */
        trialOffer: protectedProcedure.input(z.object({ coupon: z.string().max(64).optional() }).strict().optional()).query(async ({ ctx, input }) => {
            const deps = getDeps();
            const stripe = configuredStripe(deps);
            // This person first (read-only: plan, trial facts, identity, operator grant), then the fresh provider offer.
            const store = deps.store;
            if (!hasTrials(store)) throw trialError('trial_unavailable');
            const { plan } = await currentPlan(deps, ctx.user.id);
            const { facts, decision } = await trialEligibilityFor(store, deps, ctx.user.id, plan.family);
            if (!decision.eligible || facts.emailNormalized === null) throw trialError('trial_unavailable');
            const offer = await trialOfferNow(stripe, input?.coupon ?? null, deps.now());
            return { available: true as const, eligible: true as const, offer: { coupon: offer.coupon, fingerprint: offer.fingerprint } };
        }),

        quoteTrial: protectedProcedure.input(z.object({ coupon: z.string().max(64).optional() }).strict().optional()).mutation(async ({ ctx, input }) => {
            const deps = getDeps();
            const stripe = configuredStripe(deps);
            const store = deps.store;
            if (!hasTrials(store)) throw trialError('trial_unavailable');
            const { plan } = await currentPlan(deps, ctx.user.id);
            const { facts, decision } = await trialEligibilityFor(store, deps, ctx.user.id, plan.family);
            if (!decision.eligible || facts.emailNormalized === null) throw trialError('trial_unavailable');
            // The Stripe-controlled offer, resolved before anything is claimed or retired: an unavailable one refuses.
            const offer = await trialOfferNow(stripe, input?.coupon ?? null, deps.now());
            if (facts.own?.status === 'checkout') await retireTrialCheckout(stripe, facts.own.checkoutSessionId);
            const terms = trialTerms(deps.now());
            const claim = await store.claimTrialQuote({ userId: ctx.user.id, authSubject: facts.authSubject,
                emailNormalized: facts.emailNormalized, quotedAt: terms.quotedAt, trialEnd: terms.trialEnd,
                returnOrigin: billingReturnOrigin(ctx.headers) });
            if (claim.status === 'refused') throw trialError('trial_unavailable');
            return { sku: TRIAL_SKU, todayCents: 0, trialEndsAt: isoSeconds(epochSeconds(claim.trial.trialEnd)),
                firstChargeAt: isoSeconds(epochSeconds(claim.trial.trialEnd)), amountCents: terms.amountCents, currency: 'usd' as const,
                interval: 'month' as const, quoteExpiresAt: isoSeconds(epochSeconds(claim.trial.quotedAt) + 30 * 60),
                offer: { coupon: offer.coupon, fingerprint: offer.fingerprint } };
        }),

        createCheckout: protectedProcedure.input(z.object({ sku: z.enum(['standard_monthly_v3', 'premium_monthly_v3']),
            trial: z.object({ trialEndsAt: z.string().datetime({ offset: true }),
                offer: z.object({ coupon: z.string().max(64).nullable(), fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional(),
            }).strict().optional() })).mutation(async ({ ctx, input }): Promise<CheckoutStartDTO> => {
            const deps = getDeps();
            const stripe = configuredStripe(deps);
            const { plan } = await currentPlan(deps, ctx.user.id);
            if (plan.family !== 'free') throw billingError('already_subscribed', 'CONFLICT');
            // Product entitlements v1: an operator assignment in effect is the account's plan; no Stripe checkout is layered
            // over it (the operator ends it first), refused before Stripe is called. A live explicit override is one too.
            if (assignedPlanInEffect(await deps.store.operatorEntitlementsFor?.(ctx.user.id) ?? [], deps.now())) {
                throw billingError('already_subscribed', 'CONFLICT');
            }
            // Standard trial: only the caller's own fresh stored quote, re-checked now, with the end they were shown.
            let trial: { row: NonNullable<TrialFacts['own']>; store: TrialStore; offer: TrialOfferSelection } | null = null;
            if (input.trial) {
                const store = deps.store;
                if (input.sku !== TRIAL_SKU || !hasTrials(store)) throw trialError('trial_unavailable');
                const { facts, decision } = await trialEligibilityFor(store, deps, ctx.user.id, plan.family);
                if (!decision.eligible) throw trialError('trial_unavailable');
                const row = facts.own;
                if (!row || !['quoted', 'checkout'].includes(row.status) || !quoteFresh(row, deps.now())
                    || epochSeconds(row.trialEnd) !== epochSeconds(input.trial.trialEndsAt)
                    // The quote must still claim the caller's CURRENT verified identity; a re-quote moves the claim.
                    || row.authSubject !== facts.authSubject || row.emailNormalized !== facts.emailNormalized) throw trialError('trial_quote_stale');
                // Re-resolve the exact offer selected at quote against a fresh Stripe read: unavailable refuses, changed terms
                // (price, product, public state, coupon, expiry) are stale. Without `offer` only the current public offer applies.
                const offer = await trialOfferNow(stripe, input.trial.offer?.coupon ?? null, deps.now());
                if (input.trial.offer && input.trial.offer.fingerprint !== offer.fingerprint) throw trialError('trial_quote_stale');
                trial = { row, store, offer };
            }

            let customerId = await deps.store.stripeCustomerFor(ctx.user.id);
            if (customerId) {
                await refuseLiveStripeSubscription(stripe, customerId);
            } else {
                // A customer created here has no subscription and no earlier Checkout Session to expire.
                const customer = await stripeCall(() => stripe.createCustomer({
                    userId: ctx.user.id,
                    email: ctx.user.email ?? null,
                    idempotencyKey: `customer:${ctx.user.id}`,
                }));
                const linked = await deps.store.linkCustomer(ctx.user.id, customer.id);
                if (linked === 'conflict') throw billingError('customer_conflict', 'CONFLICT');
                customerId = customer.id;
            }
            // A trial's return origin is the quote's, so a retry from another owned origin sends identical terms.
            const origin = trial ? trial.row.returnOrigin : billingReturnOrigin(ctx.headers);
            const publishableKey = deps.config.stripePublishableKey;
            const returnUrl = `${origin}/billing/return?session_id={CHECKOUT_SESSION_ID}`;
            const session = await (trial ? trialCheckoutCall : stripeCall)(() => stripe.createCheckoutSession({
                customerId,
                userId: ctx.user.id,
                sku: input.sku,
                uiMode: publishableKey ? 'embedded' : 'hosted',
                automaticTax: deps.config.automaticTaxEnabled,
                adaptivePricing: deps.config.adaptivePricingEnabled,
                managedPayments: deps.config.managedPaymentsEnabled,
                returnUrl,
                successUrl: returnUrl,
                cancelUrl: `${origin}/os`,
                // One Stripe session per trial quote: a double click or second tab gets the same session back.
                idempotencyKey: trial ? `trial-checkout:${trial.row.id}:${epochSeconds(trial.row.quotedAt)}`
                    : `checkout:${ctx.user.id}:${input.sku}:${crypto.randomUUID()}`,
                ...(trial ? { trial: { trialId: trial.row.id, trialEnd: trial.row.trialEnd,
                    // Stripe idempotency compares every parameter: retries use the persisted quote's expiry too.
                    expiresAt: new Date((epochSeconds(trial.row.quotedAt) + TRIAL_CHECKOUT_TTL_SECONDS) * 1000),
                    offer: { coupon: trial.offer.coupon, fingerprint: trial.offer.fingerprint, priceId: trial.offer.priceId } } } : {}),
            }));
            if (trial) {
                const attached = await trial.store.attachTrialCheckout({ trialId: trial.row.id, userId: ctx.user.id,
                    quotedAt: trial.row.quotedAt, checkoutSessionId: session.id, customerId });
                if (attached !== 'attached') {
                    await stripe.expireCheckoutSession?.(session.id).catch(() => 'gone');
                    throw trialError('trial_quote_stale');
                }
            }
            if (publishableKey) {
                if (!session.clientSecret) throw billingError('stripe_unavailable', 'INTERNAL_SERVER_ERROR');
                return { mode: 'embedded', sessionId: session.id, clientSecret: session.clientSecret, publishableKey };
            }
            if (!session.url) throw billingError('stripe_unavailable', 'INTERNAL_SERVER_ERROR');
            return { mode: 'redirect', sessionId: session.id, url: session.url };
        }),

        /**
         * The authoritative price of a top-up before checkout: the offered pack's credits, discount and total, or
         * a custom amount's credits at the fixed tariff (no discount). Same gates and validation as checkout; reads only.
         */
        quoteTopup: protectedProcedure.input(topupInput).query(async ({ ctx, input }) => {
            const deps = getDeps();
            const stripe = configuredStripe(deps);
            if (!deps.config.stripePublishableKey) throw billingError('billing_not_configured', 'PRECONDITION_FAILED');
            if (await aiEnrollmentOf(aiMember, ctx.db, ctx.user) !== 'enrolled') {
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'ai_enrollment_required' });
            }
            const pack = await topupPackFor(stripe, input);
            return { sku: pack.sku, custom: pack.sku === CUSTOM_TOPUP_SKU, aiCredits: pack.aiCredits, creditCents: pack.creditCents,
                discountPercent: pack.discountPercent, totalCents: pack.totalCents, currency: 'usd' as const };
        }),

        createTopupCheckout: protectedProcedure.input(topupInput).mutation(async ({ ctx, input }): Promise<{ sessionId: string; clientSecret: string; publishableKey: string }> => {
            const deps = getDeps();
            const stripe = configuredStripe(deps);
            const publishableKey = deps.config.stripePublishableKey;
            if (!publishableKey) throw billingError('billing_not_configured', 'PRECONDITION_FAILED');
            // Round 5 D1: credits bought before enrollment would only wait; same rule as summary actions.topup.
            if (await aiEnrollmentOf(aiMember, ctx.db, ctx.user) !== 'enrolled') {
                throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'ai_enrollment_required' });
            }
            const pack = await topupPackFor(stripe, input);

            let customerId = await deps.store.stripeCustomerFor(ctx.user.id);
            if (!customerId) {
                const customer = await stripeCall(() => stripe.createCustomer({
                    userId: ctx.user.id, email: ctx.user.email ?? null, idempotencyKey: `customer:${ctx.user.id}`,
                }));
                const linked = await deps.store.linkCustomer(ctx.user.id, customer.id);
                if (linked === 'conflict') throw billingError('customer_conflict', 'CONFLICT');
                customerId = customer.id;
            }
            const origin = billingReturnOrigin(ctx.headers);
            const returnUrl = `${origin}/billing/return?session_id={CHECKOUT_SESSION_ID}`;
            const session = await stripeCall(() => stripe.createCheckoutSession({
                customerId, userId: ctx.user.id, sku: pack.sku,
                ...('customAmountCents' in input ? { customAmountCents: input.customAmountCents } : {}),
                uiMode: 'embedded', automaticTax: deps.config.automaticTaxEnabled, adaptivePricing: false,
                managedPayments: deps.config.managedPaymentsEnabled,
                returnUrl, successUrl: returnUrl, cancelUrl: `${origin}/os`,
                idempotencyKey: `checkout:${ctx.user.id}:${pack.sku}:${crypto.randomUUID()}`,
            }));
            if (!session.clientSecret) throw billingError('stripe_unavailable', 'INTERNAL_SERVER_ERROR');
            return { sessionId: session.id, clientSecret: session.clientSecret, publishableKey };
        }),

        previewUpgrade: protectedProcedure.input(z.object({ toSku: z.string() }))
            .mutation(async ({ ctx, input }): Promise<Omit<PreviewUpgradeOutput, 'toSku'> & { toSku: 'premium_monthly_v3' }> => {
                const deps = getDeps();
                const stripe = configuredStripe(deps);
                const { subscriptionId } = await upgradeContext(deps, stripe, ctx.user.id, input.toSku);
                const prorationDate = epochSeconds(deps.now());
                const preview = await stripeCall(() => stripe.previewUpgrade({
                    subscriptionId, toSku: 'premium_monthly_v3', prorationDate,
                }), 'upgrade_not_allowed');
                const periodStart = isoSeconds(epochSeconds(preview.periodStart));
                const periodEnd = isoSeconds(epochSeconds(preview.periodEnd));
                return {
                    toSku: 'premium_monthly_v3', prorationDate, amountDueCents: preview.amountDueCents,
                    currency: 'usd', lines: preview.lines, periodEnd,
                    grantStdSeconds: upgradeGrantSeconds({
                        periodStart, periodEnd, effectiveAt: isoSeconds(prorationDate) }),
                };
            }),

        confirmUpgrade: protectedProcedure.input(z.object({ toSku: z.string(), prorationDate: z.number().int() }))
            .mutation(async ({ ctx, input }): Promise<ConfirmUpgradeOutput> => {
                const deps = getDeps();
                const stripe = configuredStripe(deps);
                const { subscriptionId } = await upgradeContext(deps, stripe, ctx.user.id, input.toSku);
                const change = { userId: ctx.user.id, subscriptionId, kind: 'upgrade' as const };
                const inserted = await deps.store.recordPlanChange({
                    ...change, fromSku: 'standard_monthly_v3', toSku: 'premium_monthly_v3', state: 'pending',
                    stripeInvoiceId: null, stripeScheduleId: null, hostedInvoiceUrl: null, effectiveAt: null, expiresAt: null,
                });
                if (inserted === 'exists') throw billingError('upgrade_pending', 'CONFLICT');
                const result = await stripeCall(async () => {
                    try {
                        return await stripe.confirmUpgrade({ subscriptionId, toSku: 'premium_monthly_v3',
                            prorationDate: input.prorationDate, now: deps.now(),
                            idempotencyKey: `upgrade:${subscriptionId}:${input.prorationDate}` });
                    } catch (error) {
                        await deps.store.setPlanChangeState({ ...change, state: 'canceled' });
                        throw error;
                    }
                }, 'upgrade_not_allowed');
                await deps.store.setPlanChangeState({
                    ...change, state: result.status, stripeInvoiceId: result.invoiceId,
                    hostedInvoiceUrl: result.hostedInvoiceUrl, expiresAt: result.expiresAt,
                    ...(result.status === 'applied' ? { effectiveAt: new Date(input.prorationDate * 1000) } : {}),
                });
                return { ...result, expiresAt: result.expiresAt === null ? null : isoSeconds(epochSeconds(result.expiresAt)) };
            }),

        scheduleDowngrade: protectedProcedure.input(z.object({ toSku: z.string() }))
            .mutation(async ({ ctx, input }): Promise<ScheduleDowngradeOutput> => {
                const deps = getDeps();
                const stripe = configuredStripe(deps);
                if (input.toSku !== 'standard_monthly_v3') throw billingError('unknown_sku', 'BAD_REQUEST');
                const { plan, changes } = await currentPlan(deps, ctx.user.id);
                const subscriptionId = paidSubscription(plan);
                await refusePlanChangeDuringOverride(deps, ctx.user.id, 'downgrade_not_allowed');
                await ownedSubscription(deps, stripe, ctx.user.id, subscriptionId, 'downgrade_not_allowed');
                if (plan.sku !== 'premium_monthly_v3' || plan.status !== 'active'
                    || changes.some(change => change.kind === 'downgrade')) {
                    throw billingError('downgrade_not_allowed', 'PRECONDITION_FAILED');
                }
                const result = await stripeCall(() => stripe.scheduleDowngrade({
                    subscriptionId, toSku: 'standard_monthly_v3',
                    idempotencyKey: `downgrade:${subscriptionId}:${epochSeconds(plan.window.end)}`,
                }), 'downgrade_not_allowed');
                await deps.store.recordPlanChange({
                    userId: ctx.user.id, subscriptionId, kind: 'downgrade', fromSku: 'premium_monthly_v3',
                    toSku: 'standard_monthly_v3', state: 'scheduled', stripeScheduleId: result.scheduleId,
                    effectiveAt: result.effectiveAt, stripeInvoiceId: null, hostedInvoiceUrl: null, expiresAt: null,
                });
                return { effectiveAt: isoSeconds(epochSeconds(result.effectiveAt)) };
            }),

        /**
         * Premium benefits (staging switch): the signed-in Standard subscriber turns on Premium access and credits at the
         * Standard price. Stored facts only: no Stripe request of any kind (no price swap, proration or invoice). Idempotent:
         * a repeat for the same subscription changes nothing; this period's credits are one outbox row whatever the repeats.
         */
        activatePremiumBenefits: protectedProcedure.input(z.object({}).strict().optional())
            .mutation(async ({ ctx }): Promise<{ state: 'active'; activatedAt: string; credits: 'queued' | 'duplicate' | 'not_in_effect' | 'period_unpaid' }> => {
                const deps = getDeps();
                if (!deps.config.tabEnabled || !deps.store.premiumBenefitsActive || !deps.store.activatePremiumBenefits) {
                    throw billingError('premium_benefits_unavailable', 'PRECONDITION_FAILED');
                }
                const userId = ctx.user.id;
                const now = deps.now();
                const { plan, activations, eligibility } = await premiumBenefitFacts(deps, userId, now);
                if (!eligibility.ok) {
                    console.warn('[billing.benefits] activation refused', { reason: eligibility.reason });
                    throw billingError('premium_benefits_not_eligible', 'PRECONDITION_FAILED');
                }
                const subscriptionId = plan.subscriptionId!;
                const existing = activations.find(row => row.stripeSubscriptionId === subscriptionId && row.endedAt === null);
                const stored = existing ? 'exists' : await deps.store.activatePremiumBenefits({ id: crypto.randomUUID(), userId,
                    stripeSubscriptionId: subscriptionId, activatedAt: now });
                if (stored === 'unavailable') throw billingError('premium_benefits_unavailable', 'PRECONDITION_FAILED');
                const activatedAt = existing?.activatedAt
                    ?? (await deps.store.premiumBenefitActivationsFor?.(userId))?.find(row => row.stripeSubscriptionId === subscriptionId)?.activatedAt
                    ?? now;
                const credits = await enqueuePremiumBenefitCredits(deps.store, userId, now);
                console.info('[billing.benefits] activated', { outcome: stored, credits });
                return { state: 'active', activatedAt: isoSeconds(epochSeconds(activatedAt)), credits };
            }),

        /**
         * Premium benefits for the Code/Browser Upgrade chip: 'eligible', 'active' or null (switch off, tab off, not a
         * paying Standard subscriber). Database reads only: no Stripe or Gateway request, so the chip can ask on open.
         */
        premiumBenefitsState: protectedProcedure.query(async ({ ctx }): Promise<{ state: 'eligible' | 'active' | null }> => {
            const deps = getDeps();
            if (!deps.config.tabEnabled || !deps.store.premiumBenefitsActive) return { state: null };
            const { access, eligibility } = await premiumBenefitFacts(deps, ctx.user.id, deps.now());
            return { state: access.source === 'benefit' ? 'active' : eligibility.ok && !eligibility.active ? 'eligible' : null };
        }),

        cancelAtPeriodEnd: protectedProcedure.input(z.object({ cancel: z.boolean() }))
            .mutation(async ({ ctx, input }): Promise<CancelAtPeriodEndOutput> => {
                const deps = getDeps();
                const stripe = configuredStripe(deps);
                const { plan, changes } = await currentPlan(deps, ctx.user.id);
                const subscriptionId = paidSubscription(plan);
                if (changes.some(change => change.kind === 'upgrade')) throw billingError('upgrade_pending', 'CONFLICT');
                const downgrade = changes.find(change => change.kind === 'downgrade' && change.state === 'scheduled');
                if (input.cancel && downgrade?.stripeScheduleId) {
                    await ownedSubscription(deps, stripe, ctx.user.id, subscriptionId);
                    await stripeCall(() => stripe.cancelScheduledChange({ scheduleId: downgrade.stripeScheduleId! }));
                    await deps.store.setPlanChangeState({ userId: ctx.user.id, subscriptionId, kind: 'downgrade', state: 'canceled' });
                }
                await ownedSubscription(deps, stripe, ctx.user.id, subscriptionId);
                const result = await stripeCall(() => stripe.setCancelAtPeriodEnd({
                    subscriptionId, cancel: input.cancel,
                    idempotencyKey: `cancel:${subscriptionId}:${input.cancel}:${epochSeconds(deps.now())}`,
                }));
                return { cancelsAt: result.cancelsAt === null ? null : isoSeconds(epochSeconds(result.cancelsAt)) };
            }),

        setOverage: protectedProcedure.input(z.object({ enabled: z.boolean(), capCents: z.number(), termsVersion: z.string() }))
            .mutation(async ({ ctx, input }): Promise<SetOverageOutput> => {
                const deps = getDeps();
                configuredStripe(deps);
                const current = await currentPlan(deps, ctx.user.id);
                if (current.plan.sku !== 'legacy' && !(current.plan.sku === 'free_v3'
                    && current.subs.some(sub => sub.sku === 'compute_monthly_v2'))) {
                    throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
                }
                if (input.termsVersion !== OVERAGE_TERMS_VERSION) throw billingError('terms_version_mismatch', 'BAD_REQUEST');
                if (!Number.isInteger(input.capCents) || input.capCents < 0 || input.capCents > OVERAGE_MAX_CAP_CENTS
                    || input.capCents % 100 !== 0) throw billingError('cap_out_of_range', 'BAD_REQUEST');
                const { subs, userCreatedAt, changes } = current;
                const plan = current.plan.legacy ?? legacyPlanFromSubscriptions({ subs, userCreatedAt, now: deps.now() });
                // Opt-out depends on ownership, even when the subscription no longer supplies a current plan.
                const ownedCompute = subs.filter(sub => sub.sku === 'compute_monthly_v2')
                    .sort((a, b) => (b.currentPeriodEnd?.getTime() ?? 0) - (a.currentPeriodEnd?.getTime() ?? 0));
                const subscriptionId = input.enabled ? paidSubscription(plan)
                    : (ownedCompute.find(sub => sub.stripeSubscriptionId === plan.subscriptionId) ?? ownedCompute[0])?.stripeSubscriptionId;
                if (!subscriptionId || (input.enabled && (plan.sku !== 'compute_monthly_v2' || plan.status !== 'active'))) {
                    throw billingError('not_subscribed', 'PRECONDITION_FAILED');
                }
                const [paymentIssues, overageInvoices] = await Promise.all([
                    deps.store.openPaymentIssues(ctx.user.id), deps.store.overageInvoicesFor(ctx.user.id),
                ]);
                // The pinned vocabulary has no overage-payment refusal: not_subscribed
                // means overage cannot be enabled until this subscription's issue is repaired.
                if (input.enabled && (hasOveragePaymentFailure(subscriptionId, paymentIssues, overageInvoices)
                    || paymentIssues.some(issue => issue.subscriptionId === subscriptionId
                        && issue.invoiceKind === 'overage' && issue.resolvedAt === null))) {
                    throw billingError('not_subscribed', 'PRECONDITION_FAILED');
                }
                const now = deps.now();
                const recorded = await deps.store.recordConsent({ userId: ctx.user.id, subscriptionId, ...input,
                    catalogVersion: 2, rateCentsPerStdHour: OVERAGE_CENTS_PER_STD_HOUR, actor: ctx.user.id, acceptedAt: now });
                if (!input.enabled) {
                    const policy = CATALOG_V2.compute_monthly_v2.overage!;
                    const paymentFailed = hasOveragePaymentFailure(subscriptionId, paymentIssues, overageInvoices);
                    return {
                        available: plan.subscriptionId === subscriptionId && plan.planActive && !paymentFailed,
                        enabled: false, capCents: recorded.capCents, defaultCapCents: policy.defaultCapCents,
                        maxCapCents: policy.maxCapCents, centsPerStdHour: policy.centsPerStdHour, accruedCents: 0,
                        termsVersion: OVERAGE_TERMS_VERSION, acceptedVersion: recorded.termsVersion,
                        acceptedAt: isoSeconds(epochSeconds(recorded.acceptedAt)), pausedReason: paymentFailed ? 'payment_failed' : null,
                    };
                }
                const window = { start: new Date(plan.window.start), end: new Date(plan.window.end) };
                const [epochs, grants, consent, storage, sizePreference, customer] = await Promise.all([
                    deps.store.epochsFor(ctx.user.id, window.start),
                    deps.store.grantsForPeriod(ctx.user.id, window, summaryMeters(plan.family)),
                    deps.store.latestConsent(ctx.user.id, subscriptionId), deps.store.latestStorageFor(ctx.user.id),
                    deps.store.sizePreference(ctx.user.id), deps.store.stripeCustomerFor(ctx.user.id),
                ]);
                return buildSummaryV2({ config: deps.config, now, userCreatedAt, subs, epochs, grants, consent,
                    planChanges: changes, paymentIssues, overageInvoices, storage, sizePreference, hasCustomer: customer !== null }).overage!;
            }),

        selectMachine: protectedProcedure.input(z.object({ size: z.custom<SizeCode>(
            value => typeof value === 'string' && Object.prototype.hasOwnProperty.call(SIZES, value),
            { message: 'size_not_allowed' },
        ) })).mutation(async ({ ctx, input }): Promise<SelectMachineOutputV3> => {
            const deps = getDeps();
            const plan = await currentEffectivePlan(deps, ctx.user.id);
            if (plan.sku !== 'premium_monthly_v3' || plan.status !== 'active'
                || !plan.offer.machineChoice.includes(input.size)) {
                throw billingError('size_not_allowed', 'BAD_REQUEST');
            }
            await deps.store.setSizePreference(ctx.user.id, input.size);
            return { size: input.size, effective: 'next_open' };
        }),

        selectSize: protectedProcedure.input(z.object({ size: z.string() }))
            .mutation(async ({ ctx, input }): Promise<SelectSizeOutput> => {
                const deps = getDeps();
                configuredStripe(deps);
                const { plan } = await currentPlan(deps, ctx.user.id);
                // v3 plans choose through selectMachine; only legacy v2 offers use this.
                if (plan.sku !== 'legacy') throw billingError('upgrade_not_allowed', 'PRECONDITION_FAILED');
                const size = plan.offer.sizes.find(size => size === input.size);
                if (!size) throw billingError('size_not_allowed', 'BAD_REQUEST');
                await deps.store.setSizePreference(ctx.user.id, size);
                return { selectedSize: size };
            }),

        history: protectedProcedure.query(async ({ ctx }): Promise<BillingInvoiceDTO[]> => {
            const deps = getDeps();
            if (!checkoutAvailable(deps.config) || !deps.stripe) return [];
            try {
                const customerId = await deps.store.stripeCustomerFor(ctx.user.id);
                if (!customerId) return [];
                const invoices = await deps.stripe.listInvoices(customerId, 12);
                return invoices.sort((a, b) => b.created.getTime() - a.created.getTime()).slice(0, 12).map(invoice => ({
                    id: invoice.id,
                    number: invoice.number,
                    status: invoice.status,
                    kind: invoice.metadataKind === 'overage' ? 'overage'
                        : invoice.billingReason?.startsWith('subscription') ? 'subscription' : 'other',
                    amountPaidCents: invoice.amountPaidCents,
                    amountDueCents: invoice.amountDueCents,
                    currency: invoice.currency,
                    created: invoice.created.toISOString(),
                    url: invoice.hostedInvoiceUrl,
                    description: invoice.description,
                }));
            } catch {
                // Provider failures must not hide usage; error bodies can contain billing data.
                console.error('Billing invoice history unavailable');
                return [];
            }
        }),

        portal: protectedProcedure.mutation(async ({ ctx }) => {
            const deps = getDeps();
            const stripe = configuredStripe(deps);
            // An explicit override decides compute only: the portal follows the plan as before overrides (a Stripe payer
            // keeps it; an ordinary grant-only account has none).
            const plan = await currentEffectivePlan(deps, ctx.user.id, { accessOverrides: false });
            if (plan.operator) throw billingError('not_subscribed', 'PRECONDITION_FAILED');
            const customerId = await deps.store.stripeCustomerFor(ctx.user.id);
            if (!customerId) throw billingError('not_subscribed', 'PRECONDITION_FAILED');
            if (plan.subscriptionId) await ownedSubscription(deps, stripe, ctx.user.id, plan.subscriptionId);
            return stripeCall(() => stripe.createPortalSession({ customerId, returnUrl: `${billingReturnOrigin(ctx.headers)}/os` }));
        }),

        checkoutStatus: protectedProcedure.input(z.object({ sessionId: z.string() }))
            .query(async ({ ctx, input }): Promise<{ status: CheckoutStatusDTO; paymentStatus: StripeCheckoutSession['paymentStatus'] | null; sku: string | null;
                /** A Standard free-month checkout ($0 today): /billing/return must never call it a payment. */
                trial: boolean }> => {
                const deps = getDeps();
                const stripe = configuredStripe(deps);
                if (!/^cs_[A-Za-z0-9_]+$/.test(input.sessionId)) throw billingError('not_subscribed', 'BAD_REQUEST');
                const session = await stripeCall(() => stripe.retrieveCheckoutSession(input.sessionId));
                if (session.clientReferenceId !== ctx.user.id) throw billingError('not_subscribed', 'NOT_FOUND');
                // Completing Checkout can precede settlement for bank payments.
                // Missing or unrecognized payment state must not imply receipt.
                const paymentStatus = session.paymentStatus === 'paid' || session.paymentStatus === 'unpaid'
                    || session.paymentStatus === 'no_payment_required' ? session.paymentStatus : null;
                const sku = typeof session.sku === 'string' && session.sku.trim() ? session.sku : null;
                return { status: session.status === 'open' ? 'pending' : session.status, paymentStatus, sku,
                    trial: session.mode === 'subscription' && typeof session.trialId === 'string' && session.trialId !== '' };
            }),

        /**
         * A top-up's fulfilment, for the person who paid: payment alone is never "credited". `credited` means the
         * receipt this payment wrote (processor `topup_paid`, keyed by its payment intent) was delivered to the
         * Gateway; `processing` covers a webhook not processed yet and a delivery still queued or retrying; `review`
         * a delivery that failed and waits for an operator. Another person's session, or a session that is not a
         * top-up, is NOT_FOUND. Nothing identifying (customer, payment intent, event) leaves the server.
         */
        topupStatus: protectedProcedure.input(z.object({ sessionId: z.string() }).strict())
            .query(async ({ ctx, input }): Promise<{ status: CheckoutStatusDTO; paymentStatus: StripeCheckoutSession['paymentStatus'] | null;
                fulfillment: TopupFulfillment; credits: number | null }> => {
                const deps = getDeps();
                const stripe = configuredStripe(deps);
                if (!/^cs_[A-Za-z0-9_]+$/.test(input.sessionId)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'unknown_checkout' });
                const session = await stripeCall(() => stripe.retrieveCheckoutSession(input.sessionId));
                if (session.clientReferenceId !== ctx.user.id || session.mode !== 'payment' || !topupSku(session.sku)) {
                    throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown_checkout' });
                }
                const paymentStatus = session.paymentStatus === 'paid' || session.paymentStatus === 'unpaid'
                    || session.paymentStatus === 'no_payment_required' ? session.paymentStatus : null;
                const status = session.status === 'open' ? 'pending' : session.status;
                if (session.status !== 'complete' || paymentStatus !== 'paid') return { status, paymentStatus, fulfillment: 'awaiting_payment', credits: null };
                if (!session.paymentIntentId || !hasAiTopupReceipts(deps.store)) return { status, paymentStatus, fulfillment: 'processing', credits: null };
                const store = deps.store;
                let receipt: Awaited<ReturnType<AiTopupReceiptStore['aiTopupReceipt']>> = null;
                try {
                    receipt = await store.aiTopupReceipt(ctx.user.id, session.paymentIntentId);
                } catch {
                    // An unreadable receipt is not a failed payment: keep waiting.
                    console.warn('[billing.topup] receipt unavailable');
                }
                if (!receipt || receipt.userId !== ctx.user.id) return { status, paymentStatus, fulfillment: 'processing', credits: null };
                // The payer's own poll also retries their own paid, still-pending receipt (one bounded, scoped attempt
                // under the outbox's lease and backoff): delivery does not wait for the minute sweep. The answer below
                // is always the stored receipt's: an attempt that did not finish it leaves it "processing".
                const pending = (receipt.payload.delivery as { status?: unknown } | null | undefined)?.status;
                // `delivered` and `review` (a terminal refusal) both changed the stored receipt: re-read and report it.
                if (pending !== 'done' && pending !== 'failed'
                    && ['delivered', 'review'].includes(await deliverPaidTopup(deps, { paymentIntentId: session.paymentIntentId, userId: ctx.user.id }))) {
                    try {
                        receipt = await store.aiTopupReceipt(ctx.user.id, session.paymentIntentId) ?? receipt;
                    } catch {
                        console.warn('[billing.topup] receipt unavailable');
                    }
                    if (receipt.userId !== ctx.user.id) return { status, paymentStatus, fulfillment: 'processing', credits: null };
                }
                const delivery = (receipt.payload.delivery as { status?: unknown } | null | undefined)?.status;
                const credits = receipt.payload.credits;
                if (delivery === 'done') return { status, paymentStatus, fulfillment: 'credited', credits: Number.isSafeInteger(credits) ? credits as number : null };
                return { status, paymentStatus, fulfillment: delivery === 'failed' ? 'review' : 'processing', credits: null };
            }),

        /**
         * Round 3 D5, operator only (NOT_FOUND to everyone else): reset failed, still-deliverable
         * AI grants to retry. Dry run unless `apply: true`; every decision is logged.
         */
        requeueAiCredits: protectedProcedure.input(z.object({
            eventKeys: z.array(z.string().min(1).max(200)).max(200).optional(),
            userId: z.string().uuid().optional(),
            apply: z.boolean().default(false),
        }).strict().refine(value => (value.eventKeys?.length ?? 0) > 0 || value.userId !== undefined))
            .mutation(async ({ ctx, input }) => {
                let allowed = false;
                try { allowed = await isOperator(ctx.user.email); } catch { allowed = false; }
                if (!allowed) throw new TRPCError({ code: 'NOT_FOUND' });
                const deps = getDeps();
                if (!deps.aiCredits?.requeueFailed) throw billingError('billing_not_configured', 'PRECONDITION_FAILED');
                const result = await deps.aiCredits.requeueFailed({ eventKeys: input.eventKeys, userId: input.userId,
                    apply: input.apply, now: deps.now().getTime() });
                console.info(JSON.stringify({ event: 'ai-outbox-requeue-run', operator: ctx.user.id, dryRun: result.dryRun,
                    selected: result.selected, eligible: result.eligible, requeued: result.requeued }));
                return result;
            }),
    });
}

export const billingRouter = createBillingRouter(() => getBillingDeps());
export default billingRouter;
