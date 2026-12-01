/**
 * Billing ports — the interfaces the wave-2 modules meet at
 * (docs/billing/CONTRACT.md §5.2). The DB store, the Stripe REST client, the
 * webhook processor and the routes are built in parallel against THIS file,
 * so a contract described in two briefs cannot become two contracts.
 *
 * Every user id here comes from the session (tRPC), from `ezil_computers`
 * (usage ingest) or from `ezil_billing_customers` (webhooks) — never from a
 * Stripe payload's metadata.
 */
import type { IntervalRow, SubscriptionRow } from './meters';
import type { ComputeEpoch, EpochEndReason, GrantKindV2, GRANT_METER_COMPUTE, SizeCode } from './v2/contract';
import type { AccessRow } from './v3/effective-access';
import type { PremiumBenefitActivation } from './v3/premium-benefits';
import type { TrialPriceRead } from './v3/trial-campaigns';

// ── Store (implemented by `store.ts` over drizzle) ───────────────────────────

export interface StorageSample {
    computerId: string;
    bytes: bigint;
    measuredAt: Date;
}

export interface SubscriptionUpsert {
    stripeSubscriptionId: string;
    userId: string;
    status: string;
    sku: string;
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean;
    /** `created` of the Stripe event that produced this state; older states never overwrite newer ones. */
    stripeEventCreated: Date;
    /** 0021: Stripe's trial window as read with this state; omitted by writers that predate the trial. */
    trialStart?: Date | null;
    trialEnd?: Date | null;
}

export type GrantMeter = 'workspace_seconds' | 'ai_usd_micro' | typeof GRANT_METER_COMPUTE;
/** `trial_period` (0021): the Standard trial's own grant, sourced from the subscription, never an invoice. */
export type GrantKind = 'pro_period' | 'topup' | 'trial_period' | GrantKindV2;
export type GrantSource = 'invoice' | 'payment_intent' | 'refund' | 'dispute' | 'trial';

export interface GrantInsert {
    userId: string;
    meter: GrantMeter;
    kind: GrantKind;
    /** Negative for revoke/suspend. */
    amount: bigint;
    periodStart: Date | null;
    periodEnd: Date | null;
    sourceType: GrantSource;
    sourceId: string;
    subscriptionId?: string | null;
}

export interface GrantRow extends GrantInsert {
    subscriptionId: string | null;
    id: string;
    createdAt: Date;
}

export interface OutboxInsert {
    /** Unique; the Gateway's idempotency key. */
    eventKey: string;
    userId: string;
    kind: 'ai_grant' | 'ai_revoke' | 'ai_restore';
    payload: Record<string, unknown>;
}

export interface StoredComputeEpoch extends ComputeEpoch {
    deadlineAt: string | null;
    lastHeartbeatAt: string | null;
}

export interface OpenEpochInput {
    /** Admission policy; omitted preserves the legacy six-hour store bound. */
    sessionMaxSeconds?: number | null;
    userId: string;
    computerId: string;
    subscriptionId: string | null;
    size: SizeCode;
    readyAt: Date;
    /** Round down, then clamp to rounded readiness through readiness + 21,600 s. */
    deadlineAt?: Date | string | null;
    overheadSeconds?: number;
}

export interface CloseEpochInput {
    computerId: string;
    /** The open epoch the caller holds (the sweep's row): any other open epoch of the computer stays open. */
    epochId?: string;
    /** Only an epoch ready at or before this instant: a stop observed for an earlier generation never closes a later one. */
    readyBy?: Date;
    endedAt: Date;
    reason: EpochEndReason;
    overheadSeconds?: number;
}

export interface OverageConsentInsert {
    userId: string;
    subscriptionId: string;
    enabled: boolean;
    capCents: number;
    termsVersion: string;
    catalogVersion: number;
    rateCentsPerStdHour: number;
    actor: string;
    acceptedAt: Date;
}

export interface OverageConsentRow extends OverageConsentInsert {
    id: bigint;
}

export type OverageInvoiceStatus = 'pending' | 'open' | 'paid' | 'payment_failed' | 'requires_action' | 'void' | 'uncollectible';

export interface OverageInvoiceInsert {
    userId: string;
    subscriptionId: string;
    periodStart: Date;
    periodEnd: Date;
    ratingVersion: number;
    stdSecondsOver: bigint;
    cents: number;
}

export interface OverageInvoiceRow extends OverageInvoiceInsert {
    id: string;
    stripeInvoiceId: string | null;
    status: OverageInvoiceStatus;
    createdAt: Date;
    updatedAt: Date;
}

export type PlanChangeKind = 'upgrade' | 'downgrade' | 'cancel';
export type PlanChangeState = 'pending' | 'requires_action' | 'payment_failed' | 'scheduled' | 'applied' | 'expired' | 'canceled';

export interface PlanChangeInsert {
    userId: string;
    subscriptionId: string;
    kind: PlanChangeKind;
    fromSku: string;
    toSku: string | null;
    stripeInvoiceId: string | null;
    stripeScheduleId: string | null;
    hostedInvoiceUrl: string | null;
    state: PlanChangeState;
    effectiveAt: Date | null;
    expiresAt: Date | null;
}

export interface PlanChangeRow extends PlanChangeInsert {
    id: string;
    createdAt: Date;
    updatedAt: Date;
}

export interface PlanChangeStateUpdate {
    userId: string;
    subscriptionId: string;
    kind: PlanChangeKind;
    state: PlanChangeState;
    stripeInvoiceId?: string | null;
    effectiveAt?: Date | null;
    hostedInvoiceUrl?: string | null;
    expiresAt?: Date | null;
}

export interface PaymentIssueInsert {
    stripeInvoiceId: string;
    userId: string;
    subscriptionId: string | null;
    invoiceKind: 'subscription' | 'upgrade' | 'overage';
    issue: 'payment_failed' | 'requires_action' | 'voided' | 'uncollectible';
    hostedInvoiceUrl: string | null;
    eventCreated: Date;
}

export interface PaymentIssueRow extends Omit<PaymentIssueInsert, 'eventCreated'> {
    stripeEventCreated: Date;
    resolvedAt: Date | null;
    updatedAt: Date;
}

export interface BillingStore {
    // v2 ledger, compute and payment state
    grantsForPeriod(userId: string, window: { start: Date; end: Date }, meters: GrantMeter[]): Promise<GrantRow[]>;
    openEpoch(input: OpenEpochInput): Promise<{ status: 'opened' | 'exists' | 'concurrent'; epoch: StoredComputeEpoch }>;
    /** These computer-scoped operations require ownership checks by the caller. */
    openEpochFor(computerId: string): Promise<StoredComputeEpoch | null>;
    touchEpoch(computerId: string, at: Date): Promise<'touched' | 'not_open'>;
    /** Across users; oldest effective deadline first, capped at 200 rows. */
    openEpochsForSweep(input: { limit: number }): Promise<StoredComputeEpoch[]>;
    /** Recent policy closes, newest first, for computers with no open epoch; capped at 200. */
    policyClosedEpochsSince(since: Date, limit: number): Promise<StoredComputeEpoch[]>;
    /** Computer ownership is checked by the caller, as for closeInterval. */
    closeEpoch(input: CloseEpochInput): Promise<'closed' | 'not_open'>;
    /** Rating reads also accept legacy epochs without session metadata. */
    epochsFor(userId: string, since: Date): Promise<readonly (ComputeEpoch & Partial<StoredComputeEpoch>)[]>;
    /** Appends each distinct decision once; exact replays retain the original identity. */
    recordConsent(input: OverageConsentInsert): Promise<OverageConsentRow>;
    /** Latest acceptance strictly before the exclusive period end; ties use audit identity. */
    consentAsOf(userId: string, subscriptionId: string, at: Date): Promise<OverageConsentRow | null>;
    /** Latest decision at or before start, then decisions strictly inside the period, ordered by (acceptedAt, id). */
    consentDecisionsForPeriod(userId: string, subscriptionId: string, start: Date, end: Date): Promise<OverageConsentRow[]>;
    latestConsent(userId: string, subscriptionId: string): Promise<OverageConsentRow | null>;
    upsertOverageInvoice(input: OverageInvoiceInsert): Promise<{ status: 'inserted' | 'exists'; row: OverageInvoiceRow }>;
    attachOverageStripeInvoice(id: string, stripeInvoiceId: string): Promise<void>;
    /** Only pending rows become open; webhook outcomes are preserved. */
    markOverageInvoiceOpen(stripeInvoiceId: string): Promise<void>;
    setOverageInvoiceStatus(stripeInvoiceId: string, status: OverageInvoiceStatus): Promise<'updated' | 'not_found'>;
    overageInvoiceByStripeId(stripeInvoiceId: string): Promise<OverageInvoiceRow | null>;
    overageInvoicesFor(userId: string): Promise<OverageInvoiceRow[]>;
    recordPlanChange(input: PlanChangeInsert): Promise<'inserted' | 'exists'>;
    setPlanChangeState(input: PlanChangeStateUpdate): Promise<void>;
    openPlanChanges(userId: string): Promise<PlanChangeRow[]>;
    recordPaymentIssue(input: PaymentIssueInsert): Promise<void>;
    resolvePaymentIssue(stripeInvoiceId: string, eventCreated: Date): Promise<void>;
    openPaymentIssues(userId: string): Promise<PaymentIssueRow[]>;
    setSizePreference(userId: string, size: SizeCode): Promise<void>;
    sizePreference(userId: string): Promise<SizeCode | null>;
    userCreatedAt(userId: string): Promise<Date | null>;

    // reads
    stripeCustomerFor(userId: string): Promise<string | null>;
    userForStripeCustomer(stripeCustomerId: string): Promise<string | null>;
    subscriptionsFor(userId: string): Promise<SubscriptionRow[]>;
    /**
     * Product entitlements v1: the account's operator assignments (never Stripe rows), newest first. Optional: a store
     * without it (or before 0019 is applied) has none, and every reader then resolves Stripe or Free exactly as before.
     * Explicit access overrides ride in the same list (`accessOverride: true`, effective-access.ts).
     */
    operatorEntitlementsFor?(userId: string): Promise<AccessRow[]>;
    /**
     * Premium benefits (v3/premium-benefits.ts): whether the staging switch is on for this store (`premiumBenefitsActive`).
     * Only then does `operatorEntitlementsFor` add the account's benefit rows (`benefit` set) and do the methods below act.
     */
    premiumBenefitsActive?: boolean;
    /** This account's benefit activations; [] while the switch is off or before the staging table exists. */
    premiumBenefitActivationsFor?(userId: string): Promise<PremiumBenefitActivation[]>;
    /** One activation per (account, subscription), idempotent; `unavailable` while the switch is off or without the table. */
    activatePremiumBenefits?(input: { id: string; userId: string; stripeSubscriptionId: string; activatedAt: Date }): Promise<'inserted' | 'exists' | 'unavailable'>;
    /** The AI grant outbox row with this event key (any delivery state), or null. */
    outboxGrantByKey?(eventKey: string): Promise<OutboxInsert | null>;
    /** Intervals that overlap `[since, ∞)`, open ones included. */
    intervalsFor(userId: string, since: Date): Promise<IntervalRow[]>;
    /** Newest sample per computer. */
    latestStorageFor(userId: string): Promise<StorageSample[]>;
    grantsBySource(sourceType: GrantSource, sourceId: string): Promise<GrantRow[]>;
    /** Stored AI receipts retain the original policy when reversing an older invoice. */
    aiCreditGrantsByInvoice?(userId: string, invoiceId: string): Promise<OutboxInsert[]>;
    computerOwner(computerId: string): Promise<string | null>;
    /** The computer's placement provider (`aws-ec2`, …), or null without a placement or placement table. */
    placementProvider?(computerId: string): Promise<string | null>;

    // writes — each idempotent
    linkCustomer(userId: string, stripeCustomerId: string): Promise<'linked' | 'exists' | 'conflict'>;
    /**
     * Inbox insert. `processed` = seen and successfully applied (acknowledge, do
     * nothing); `unprocessed` = seen before but never finished (re-run: every
     * write below is idempotent, so reprocessing is safe).
     */
    recordEvent(event: { eventId: string; type: string; livemode: boolean; payloadSha256: string }): Promise<'new' | 'processed' | 'unprocessed' | 'conflict'>;
    markEventProcessed(eventId: string, outcome: string): Promise<void>;
    upsertSubscription(row: SubscriptionUpsert): Promise<'applied' | 'stale' | 'conflict'>;
    insertGrant(grant: GrantInsert): Promise<'inserted' | 'duplicate'>;
    enqueueOutbox(item: OutboxInsert): Promise<'queued' | 'duplicate'>;

    // usage ingest (computer ownership already checked by the caller)
    latestIntervalFor(computerId: string): Promise<{ endedAt: Date | null } | null>;
    openInterval(userId: string, computerId: string, at: Date, source: string): Promise<void>;
    touchInterval(computerId: string, at: Date): Promise<void>;
    closeInterval(computerId: string, at: Date, reason: string): Promise<void>;
    insertStorageSample(userId: string, sample: StorageSample & { source: string }): Promise<void>;
    /**
     * The host agent's sample, at most once per (computer, measured_at, source): a retried
     * POST is `duplicate`, not a second row. Serialised per computer by an advisory lock
     * (the append-only table has no unique key and this lane adds no migration).
     */
    insertStorageSampleOnce?(userId: string, sample: StorageSample & { source: string }): Promise<'recorded' | 'duplicate'>;
    /** Close every open interval last seen before `staleBefore`, ending it at its `last_seen_at`. Returns how many. */
    closeStaleIntervals(staleBefore: Date, reason: string): Promise<number>;
}

// ── Stripe (implemented by `stripe/client.ts`) ───────────────────────────────

export interface StripeSubscription {
    id: string;
    customer: string;
    status: string;
    cancelAtPeriodEnd: boolean;
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
    items: { id: string | null; priceId: string | null; lookupKey: string | null }[];
    defaultPaymentMethod: string | null;
    scheduleId: string | null;
    latestInvoiceId: string | null;
    pendingUpdateExpiresAt: Date | null;
    /** Known catalog SKU from metadata or the first recognized item lookup key. */
    sku: string | null;
    /** Stripe's trial window (null without a trial). Optional for adapters that predate the trial. */
    trialStart?: Date | null;
    trialEnd?: Date | null;
    /** `metadata.ezil_trial` written by our own trial checkout: the trial row id, never an owner. */
    trialId?: string | null;
    /** When the subscription ended (canceled / incomplete_expired); null while it lives. */
    endedAt?: Date | null;
}

export interface StripeInvoice {
    id: string;
    customer: string;
    status: string;
    subscriptionId: string | null;
    billingReason: string | null;
    metadataKind: string | null;
    hostedInvoiceUrl: string | null;
    /**
     * Stripe's `total` and `amount_paid` in the invoice currency's minor unit. A period grant needs a
     * positive total: a $0 invoice (a trial, a 100% coupon) is never proof that a period was paid.
     */
    total: number;
    amountPaid: number;
    lines: {
        id: string;
        lookupKey: string | null;
        subscriptionId: string | null;
        proration: boolean;
        amount: number;
        periodStart: Date | null;
        periodEnd: Date | null;
    }[];
    periodStart: Date | null;
    periodEnd: Date | null;
}

export interface StripeCheckoutSession {
    id: string;
    customer: string | null;
    clientReferenceId: string | null;
    mode: 'payment' | 'subscription' | 'setup';
    status: 'open' | 'complete' | 'expired';
    paymentStatus: 'paid' | 'unpaid' | 'no_payment_required';
    paymentIntentId: string | null;
    /** `metadata.sku` set by our own checkout. */
    sku: string | null;
    /** Verified Stripe amount/currency and raw metadata for top-up reconciliation. */
    amountTotal?: number | null;
    currency?: string | null;
    metadataCredits?: string | null;
    /** `metadata.ezil_trial` of our own trial checkout (the trial row id); null otherwise. */
    trialId?: string | null;
}

export interface StripeCharge {
    id: string;
    customer: string | null;
    invoiceId: string | null;
    paymentIntentId: string | null;
    amount: number;
    amountRefunded: number;
    refunded: boolean;
}

export interface CheckoutRequest {
    customerId: string;
    userId: string;
    sku: string;
    customAmountCents?: number;
    /**
     * `embedded` (default for the OS): Stripe Embedded Checkout mounted in an
     * OS window — `ui_mode=embedded_page`, `return_url` = `returnUrl`,
     * `redirect_on_completion=if_required`, so card / Link / wallet payments
     * finish in place with no redirect. `hosted`: the redirect page, kept for
     * clients that cannot load Stripe.js (`successUrl` / `cancelUrl`).
     */
    uiMode: 'embedded' | 'hosted';
    /** Stripe Tax on the session (`BILLING_AUTOMATIC_TAX=1`). */
    automaticTax: boolean;
    /** Stripe Adaptive Pricing / local currency (`BILLING_ADAPTIVE_PRICING=1`). Optional, default off. */
    adaptivePricing?: boolean;
    /** Stripe is merchant of record; when true, automaticTax/adaptivePricing are ignored. */
    managedPayments?: boolean;
    returnUrl: string;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey: string;
    /**
     * Standard trial (0021): the server-quoted trial end (the first charge) and the trial row id. Set only by the
     * router after its eligibility check; the session then collects a payment method with no charge today.
     */
    trial?: { trialId: string; trialEnd: Date; expiresAt: Date;
        /**
         * The re-resolved Stripe-controlled campaign offer (v3/trial-campaigns.ts): attribution metadata only, never a
         * discount, and the EXACT price verified by that read (used instead of the cached lookup-key price).
         */
        offer?: { coupon: string | null; fingerprint: string; priceId: string } };
}

export interface CheckoutSessionCreated {
    id: string;
    /** Hosted mode only. */
    url: string | null;
    /** Embedded mode only — handed to Stripe.js `initEmbeddedCheckout`. */
    clientSecret: string | null;
}

export interface StripeInvoiceSummary {
    id: string;
    number: string | null;
    status: string;
    amountPaidCents: number;
    amountDueCents: number;
    metadataKind: string | null;
    billingReason: string | null;
    currency: string;
    created: Date;
    hostedInvoiceUrl: string | null;
    description: string | null;
}

export type StripeInvoicePaymentState = 'paid' | 'requires_action' | 'processing' | 'failed' | 'none';

export interface StripePackPrice {
    id: string;
    productId: string | null;
    active: boolean;
    type: string;
    currency: string;
    unitAmount: number | null;
}

export interface StripeProduct {
    id: string;
    active: boolean;
    defaultPrice: string | null;
    metadata: Record<string, string>;
}

export interface StripeCoupon {
    id: string;
    valid: boolean;
    percentOff: number | null;
    amountOff: number | null;
}

export interface StripeCheckoutLineItem {
    quantity: number | null;
    price: StripePackPrice | null;
}

export interface StripePackApi {
    /** Account fingerprint: reuse process caches across per-request adapters. */
    readonly packCacheKey?: string;
    listProducts(): Promise<StripeProduct[]>;
    retrieveProduct(id: string): Promise<StripeProduct>;
    retrievePackPrice(id: string): Promise<StripePackPrice>;
    retrieveCoupon(id: string): Promise<StripeCoupon | null>;
    /**
     * Every active price of the Standard monthly v3 lookup key with its Product expanded (metadata included), read fresh:
     * no cache. v3/trial-campaigns.ts decides validity. Throws on a provider error or abort; a missing reader offers no trial.
     */
    readTrialCampaigns?(signal?: AbortSignal): Promise<TrialPriceRead>;
    retrieveCheckoutLineItems(sessionId: string): Promise<StripeCheckoutLineItem[]>;
}

export interface StripeApi extends StripePackApi {
    previewRenewal?(subscriptionId: string): Promise<{ at: Date; amountCents: number } | null>;
    resolvePrice(lookupKey: string): Promise<StripePrice>;
    previewUpgrade(input: { subscriptionId: string; toSku: 'compute_monthly_v2' | 'premium_monthly_v3'; prorationDate: number }): Promise<StripeUpgradePreview>;
    confirmUpgrade(input: { subscriptionId: string; toSku: 'compute_monthly_v2' | 'premium_monthly_v3'; prorationDate: number; now: Date; idempotencyKey: string }): Promise<StripeUpgradeResult>;
    scheduleDowngrade(input: { subscriptionId: string; toSku: 'standard_monthly_v2' | 'standard_monthly_v3'; idempotencyKey: string }): Promise<{ scheduleId: string; effectiveAt: Date }>;
    cancelScheduledChange(input: { scheduleId: string }): Promise<void>;
    setCancelAtPeriodEnd(input: { subscriptionId: string; cancel: boolean; idempotencyKey: string }): Promise<{ cancelsAt: Date | null }>;
    createCustomer(input: { userId: string; email: string | null; idempotencyKey: string }): Promise<{ id: string }>;
    createCheckoutSession(input: CheckoutRequest): Promise<CheckoutSessionCreated>;
    /** Every subscription of one customer, any status (Stripe `status=all`), all pages: the checkout guard filters them. */
    listCustomerSubscriptions(customerId: string): Promise<{ id: string; status: string }[]>;
    /** One customer's OPEN Checkout Sessions (`status=open`), all pages, with their mode. */
    listOpenCheckoutSessions(customerId: string): Promise<{ id: string; mode: string }[]>;
    /** Newest first. */
    listInvoices(customerId: string, limit: number): Promise<StripeInvoiceSummary[]>;
    createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
    retrieveSubscription(id: string): Promise<StripeSubscription>;
    retrieveInvoice(id: string): Promise<StripeInvoice>;
    retrieveInvoicePaymentState(invoiceId: string): Promise<StripeInvoicePaymentState>;
    retrieveCheckoutSession(id: string): Promise<StripeCheckoutSession>;
    retrieveCharge(id: string): Promise<StripeCharge>;
    /** Expire one open Checkout Session so it can no longer be paid (Stripe refuses one that is not open); for a
     *  superseded trial checkout, 'complete' when it already finished. */
    expireCheckoutSession(id: string): Promise<'expired' | 'complete' | 'gone'>;
}

export interface StripePrice {
    id: string;
    lookupKey: string;
    unitAmount: number | null;
    currency: string;
    recurring: boolean;
}

export interface StripeUpgradePreview {
    prorationDate: number;
    amountDueCents: number;
    currency: string;
    lines: { description: string; amountCents: number }[];
    periodStart: Date;
    periodEnd: Date;
}

export interface StripeUpgradeResult {
    status: 'applied' | 'requires_action' | 'payment_failed';
    invoiceId: string;
    hostedInvoiceUrl: string | null;
    expiresAt: Date | null;
}

export interface OverageInvoiceRequest {
    customerId: string;
    subscriptionId: string;
    periodStart: Date;
    periodEnd: Date;
    ratingVersion: number;
    cents: number;
    overageEnabled: boolean;
    now: Date;
    existingInvoiceId?: string | null;
}

export type OverageInvoiceResult =
    | { status: 'invoiced'; invoiceId: string; invoiceStatus: string; hostedInvoiceUrl: string | null }
    | { status: 'skipped'; reason: 'overage_disabled' | 'nothing_to_bill' | 'period_not_closed' };

export interface UsageBillingPort {
    invoiceOverage(input: OverageInvoiceRequest, hooks?: { onDraftCreated?: (invoiceId: string) => Promise<void> }): Promise<OverageInvoiceResult>;
}

// ── Processor / handlers ──────────────────────────────────────────────────────

/** A signed event from the desktop Worker (`POST /api/billing/usage`). Instants are ISO strings; bytes a decimal string. */
export type UsageEvent =
    | { type: 'start' | 'stop' | 'heartbeat'; computerId: string; at: string; reason?: string }
    | { type: 'storage'; computerId: string; at: string; bytes: string };

export interface ProcessorDeps {
    store: BillingStore;
    stripe: StripeApi;
    now: () => Date;
}

/** What routes and tRPC procedures receive (built once by `deps.ts`). */
export interface BillingDeps {
    config: import('./config').BillingConfig;
    store: BillingStore;
    aiCredits?: import('./ai-credit-outbox').AiCreditOutboxStore;
    /** Null unless `STRIPE_SECRET` is set. */
    stripe: StripeApi | null;
    usage: UsageBillingPort | null;
    now: () => Date;
}
