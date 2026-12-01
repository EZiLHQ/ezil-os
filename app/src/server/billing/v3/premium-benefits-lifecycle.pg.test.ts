/**
 * Premium benefits on Standard billing: the activation lifecycle end to end on a FRESH, DISPOSABLE local Postgres.
 *
 * Real code: the billing tRPC router (summary, premiumBenefitsState, activatePremiumBenefits, selectMachine, previewUpgrade),
 * `createBillingStore` wired exactly as deps.ts wires it (`premiumBenefitsActive(readBillingConfig(env))`), the Stripe event
 * processor (customer.subscription.*, invoice.paid, charge.refunded), the compute entitlement reader with new-volume sizing,
 * and the AI credit outbox drain. Fakes, all local: Stripe (fixtures only; every write and every unexpected read throws and is
 * recorded) and the Gateway (HMAC checked, one apply per event id). Global fetch throws; the EC2 describer is a recorder.
 *
 * It COMMITS rows, so it refuses (fails, never skips) a database that is not fresh and on loopback, and runs only with
 * BILLING_TEST_DATABASE_URL and PREMIUM_LIFECYCLE_DB=disposable. With PREMIUM_LIFECYCLE_NETNS=1 it also asserts the process
 * sees a loopback interface only (run inside a `--network none` container's network namespace).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => { throw new Error('Tests must inject billing ports'); } }));
vi.mock('@/server/auth/auth0', () => ({ auth0Enabled: () => true }));
vi.mock('@/server/lib/compute/provider-migrate-orchestrator', () => ({ schedulePaidMigration: vi.fn() }));
vi.mock('@/utils/supabase/server', () => ({ createClient: vi.fn() }));
const aws = vi.hoisted(() => ({ describeVolume: vi.fn<(region: string, volumeId: string) => Promise<{ sizeGiB?: number } | null>>(async () => null) }));
vi.mock('@/server/lib/compute/aws-clients', async importOriginal => ({
    ...await importOriginal<typeof import('@/server/lib/compute/aws-clients')>(),
    sharedAwsSdkCollaborators: () => ({ describer: { describeVolume: aws.describeVolume } }),
}));

import { createBillingRouter } from '@/server/api/routers/billing';
import type { createTRPCContext } from '@/server/api/trpc';
import * as schema from '@/server/db/schema';
import { awsTierForSize, dataGiBForNewVolume } from '@/server/lib/compute/aws-config';
import { drainAiCreditOutbox } from '../ai-credit-outbox';
import { createAiCreditOutboxStore } from '../ai-credit-outbox-store';
import { signAiGatewayBody } from '../ai-gateway-client';
import { premiumBenefitsActive, readBillingConfig } from '../config';
import { benefitGrantEventKey } from '../premium-benefit-credits';
import { readPremiumBenefitActivations } from '../premium-benefits-store';
import { processStripeEvent } from '../processor';
import type { BillingDeps, StripeApi, StripeInvoice, StripeSubscription } from '../ports';
import { createBillingStore } from '../store';
import type { StripeEventLike } from '../stripe/events';
import { billingV2EntitlementReader, loadComputeBillingState } from '../v2/compute-access';
import { CATALOG_V3, type BillingSummaryV3 } from './contract';

type Database = typeof import('@/server/db').db;
type Ctx = Awaited<ReturnType<typeof createTRPCContext>>;
type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

const url = process.env.BILLING_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.PREMIUM_LIFECYCLE_DB === 'disposable';
const STANDARD = CATALOG_V3.standard_monthly_v3, PREMIUM = CATALOG_V3.premium_monthly_v3;
const SQL_FILE = path.resolve(__dirname, '../../../../../docs/billing/sql/premium_benefits_staging.sql.txt');

const P1 = { start: new Date('2026-11-10T00:00:00Z'), end: new Date('2026-12-10T00:00:00Z') };
const P2 = { start: P1.end, end: new Date('2027-01-10T00:00:00Z') };
const P3 = { start: P2.end, end: new Date('2027-02-10T00:00:00Z') };
const AT = {
    created: new Date('2026-11-10T00:05:00Z'), p1: new Date('2026-11-20T12:00:00Z'),
    p2Due: new Date('2026-12-10T01:00:00Z'), p2: new Date('2026-12-10T02:00:00Z'), p2Refund: new Date('2026-12-12T09:00:00Z'),
    p3: new Date('2027-01-10T02:00:00Z'),
};

/** Literal environments only (never process.env): the base is Billing on with a test-mode Stripe key and no Gateway URL. */
const ENV_BASE: Env = { BILLING_TAB_ENABLED: '1', CHECKOUT_ENABLED: '1', STRIPE_SECRET: 'sk_test_premium_lifecycle',
    STRIPE_PUBLISHABLE_KEY: 'pk_test_premium_lifecycle' };
const SWITCH_ON: Env = { ...ENV_BASE, BILLING_PREMIUM_BENEFITS: '1' };
const GATEWAY = { fundingUrl: 'https://gateway.test', fundingHmacSecret: 'premium-lifecycle-test-only' };

const buyer = { id: randomUUID(), email: 'premium-lifecycle-standard@example.invalid', account: 'a0000000-1111-4222-8333-000000000001',
    customer: 'cus_lifecycle_standard', sub: 'sub_lifecycle_standard' };
const payer = { id: randomUUID(), email: 'premium-lifecycle-premium@example.invalid', account: 'a0000000-1111-4222-8333-000000000002',
    customer: 'cus_lifecycle_premium', sub: 'sub_lifecycle_premium' };

const rowsOf = (result: unknown): Row[] => [...(result as Iterable<Row>)];
const unix = (d: Date) => Math.floor(d.getTime() / 1000);
function pgCode(error: unknown): string | undefined {
    for (let e = error as { code?: string; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
        if (typeof e.code === 'string') return e.code;
    }
    return undefined;
}

// ---- Local fake Stripe: one account per subscription; reads return copies of fixtures, everything else throws. ----

interface StripeAccount {
    customer: string;
    subscription: StripeSubscription;
    price: { id: string; lookupKey: string; unitAmountCents: number; currency: 'usd' };
    discounts: string[];
    invoices: Map<string, StripeInvoice>;
    charges: Map<string, Awaited<ReturnType<StripeApi['retrieveCharge']>>>;
}
const REFUSED = new Set(['previewUpgrade', 'confirmUpgrade', 'scheduleDowngrade', 'cancelScheduledChange', 'setCancelAtPeriodEnd',
    'createCustomer', 'createCheckoutSession', 'createPortalSession', 'expireCheckoutSession']);

function fakeStripe() {
    const accounts = new Map<string, StripeAccount>();
    const calls: string[] = [];
    const account = (subscriptionId: string) => {
        const found = accounts.get(subscriptionId);
        if (!found) throw new Error(`fake Stripe: no subscription ${subscriptionId}`);
        return found;
    };
    const read = <A extends unknown[], R>(name: string, fn: (...args: A) => R) => async (...args: A): Promise<Awaited<R>> => {
        calls.push(name);
        return await fn(...args);
    };
    const refuse = (name: string) => async (): Promise<never> => {
        calls.push(name);
        throw new Error(`fake Stripe: ${name} refused (this proof allows no Stripe write and no unexpected read)`);
    };
    const api: StripeApi = {
        listProducts: read('listProducts', () => []),
        retrieveProduct: refuse('retrieveProduct'),
        retrievePackPrice: refuse('retrievePackPrice'),
        retrieveCoupon: refuse('retrieveCoupon'),
        retrieveCheckoutLineItems: refuse('retrieveCheckoutLineItems'),
        resolvePrice: refuse('resolvePrice'),
        previewUpgrade: refuse('previewUpgrade'),
        confirmUpgrade: refuse('confirmUpgrade'),
        scheduleDowngrade: refuse('scheduleDowngrade'),
        cancelScheduledChange: refuse('cancelScheduledChange'),
        setCancelAtPeriodEnd: refuse('setCancelAtPeriodEnd'),
        createCustomer: refuse('createCustomer'),
        createCheckoutSession: refuse('createCheckoutSession'),
        createPortalSession: refuse('createPortalSession'),
        expireCheckoutSession: refuse('expireCheckoutSession'),
        listCustomerSubscriptions: refuse('listCustomerSubscriptions'),
        listOpenCheckoutSessions: refuse('listOpenCheckoutSessions'),
        listInvoices: read('listInvoices', () => []),
        retrieveSubscription: read('retrieveSubscription', (id: string) => structuredClone(account(id).subscription)),
        retrieveInvoice: read('retrieveInvoice', (id: string) => {
            for (const a of accounts.values()) if (a.invoices.has(id)) return structuredClone(a.invoices.get(id)!);
            throw new Error(`fake Stripe: no invoice ${id}`);
        }),
        retrieveInvoicePaymentState: refuse('retrieveInvoicePaymentState'),
        retrieveCheckoutSession: refuse('retrieveCheckoutSession'),
        retrieveCharge: read('retrieveCharge', (id: string) => {
            for (const a of accounts.values()) if (a.charges.has(id)) return structuredClone(a.charges.get(id)!);
            throw new Error(`fake Stripe: no charge ${id}`);
        }),
        previewRenewal: read('previewRenewal', (id: string) => ({ at: account(id).subscription.currentPeriodEnd!, amountCents: account(id).price.unitAmountCents })),
    };
    /** What Stripe holds for the subscription's price: the item, the price, discounts, pending update, schedule. */
    const priceState = (subscriptionId: string) => {
        const a = account(subscriptionId);
        return structuredClone({ items: a.subscription.items, sku: a.subscription.sku, price: a.price, discounts: a.discounts,
            pendingUpdateExpiresAt: a.subscription.pendingUpdateExpiresAt, scheduleId: a.subscription.scheduleId,
            cancelAtPeriodEnd: a.subscription.cancelAtPeriodEnd, status: a.subscription.status });
    };
    return { api, calls, accounts, priceState, refused: () => calls.filter(name => REFUSED.has(name)) };
}

function stripeAccount(user: typeof buyer, sku: 'standard_monthly_v3' | 'premium_monthly_v3'): StripeAccount {
    const offer = CATALOG_V3[sku];
    return {
        customer: user.customer,
        subscription: { id: user.sub, customer: user.customer, status: 'active', cancelAtPeriodEnd: false,
            currentPeriodStart: P1.start, currentPeriodEnd: P1.end,
            items: [{ id: `si_${user.sub}`, priceId: `price_${sku}`, lookupKey: offer.stripeLookupKey }],
            defaultPaymentMethod: 'pm_card_visa', scheduleId: null, latestInvoiceId: `in_${user.sub}_p1`, pendingUpdateExpiresAt: null,
            sku, trialStart: null, trialEnd: null, trialId: null, endedAt: null },
        price: { id: `price_${sku}`, lookupKey: offer.stripeLookupKey!, unitAmountCents: offer.priceCents, currency: 'usd' },
        discounts: [],
        invoices: new Map(),
        charges: new Map(),
    };
}

function addInvoice(a: StripeAccount, id: string, period: { start: Date; end: Date }, reason: 'subscription_create' | 'subscription_cycle') {
    a.invoices.set(id, { id, customer: a.customer, status: 'paid', subscriptionId: a.subscription.id, billingReason: reason,
        metadataKind: null, hostedInvoiceUrl: null, total: a.price.unitAmountCents, amountPaid: a.price.unitAmountCents,
        periodStart: period.start, periodEnd: period.end,
        lines: [{ id: `il_${id}`, lookupKey: a.price.lookupKey, subscriptionId: a.subscription.id, amount: a.price.unitAmountCents,
            proration: false, periodStart: period.start, periodEnd: period.end }] });
    a.subscription.latestInvoiceId = id;
}

// ---- Local fake Gateway: HMAC checked, each event id applied once, a balance per account. ----

function fakeGateway() {
    const applied = new Map<string, { eventId: string; entitlementId: string; action: string; credits: number; accountPublicId: string }>();
    const requests: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const target = String(input);
        requests.push(target);
        if (target !== `${GATEWAY.fundingUrl}/v1/integrations/entitlements`) return new Response(null, { status: 404 });
        const body = String(init!.body), headers = new Headers(init!.headers);
        if (headers.get('x-ezil-signature') !== signAiGatewayBody(GATEWAY.fundingHmacSecret, headers.get('x-ezil-timestamp')!, body)) {
            return new Response(null, { status: 401 });
        }
        const event = JSON.parse(body) as { eventId: string; entitlementId: string; action: string; credits: number; accountPublicId: string };
        if (!applied.has(event.eventId)) applied.set(event.eventId, event);
        return Response.json({ ok: true });
    });
    const credits = (account: string, entitlementPart = '') => [...applied.values()]
        .filter(e => e.accountPublicId === account && e.entitlementId.includes(entitlementPart))
        .reduce((sum, e) => sum + (e.action === 'revoke' ? -e.credits : e.credits), 0);
    return { fetcher, applied, requests, credits };
}

describe.skipIf(!enabled)('premium benefits lifecycle on a fresh disposable Postgres (real router/store/processor, fake Stripe and Gateway)', () => {
    let client: ReturnType<typeof postgres>;
    let db: Database;
    const stripe = fakeStripe();
    const gateway = fakeGateway();
    const network: string[] = [];
    const q = async (query: SQL) => rowsOf(await db.execute(query));

    function depsFor(env: Env, now: Date): BillingDeps & { stripe: StripeApi } {
        const config = readBillingConfig(env);
        // As deps.ts wires them; only Stripe (and the absent usage meter) are fakes.
        return { config, store: createBillingStore(db, { premiumBenefits: premiumBenefitsActive(config) }),
            aiCredits: createAiCreditOutboxStore(db, config.fundingUrl), stripe: stripe.api, usage: null, now: () => now };
    }
    function callerFor(deps: BillingDeps, user: { id: string; email: string } = buyer) {
        const ctx: Ctx = { db: db as unknown as Ctx['db'], headers: new Headers({ origin: 'https://os-staging.example' }),
            user: { id: user.id, email: user.email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: AT.created.toISOString() } };
        return createBillingRouter(() => deps, { aiMember: async () => user === payer ? payer.account : buyer.account }).createCaller(ctx);
    }
    const summaryOf = async (deps: BillingDeps, user: { id: string; email: string } = buyer) =>
        await callerFor(deps, user).summary() as unknown as BillingSummaryV3;
    /** What the compute side would open: the entitlement reader's plan and size, and the next NEW data volume's GiB. */
    async function allocation(deps: BillingDeps, userId: string) {
        const entitlement = (await billingV2EntitlementReader(() => deps).read(userId))!;
        const state = await loadComputeBillingState(deps, userId, deps.now());
        return { planId: entitlement.planId, status: entitlement.status, size: entitlement.size,
            newVolumeGiB: dataGiBForNewVolume(awsTierForSize(entitlement.size!)!, entitlement.planId),
            allowanceStdSeconds: state.allowanceStdSeconds, usedStdSeconds: state.usedStdSeconds, sessionMaxSeconds: state.sessionMaxSeconds };
    }
    const outbox = (userId: string) => q(sql`SELECT event_key, kind, (payload->>'credits')::int AS credits, payload->>'entitlementId' AS entitlement
        FROM public.ezil_billing_outbox WHERE user_id = ${userId}::uuid ORDER BY event_key`);
    const activations = (userId: string) => q(sql`SELECT id::text AS id, stripe_subscription_id, activated_at, ended_at, end_reason
        FROM public.ezil_premium_benefit_activations WHERE user_id = ${userId}::uuid`);
    /** Billing as stored, read directly (not through the API): the price-bearing subscription row and every money-side table. */
    async function billingRows(userId: string) {
        return {
            subscriptions: await q(sql`SELECT stripe_subscription_id, status, sku, current_period_start, current_period_end, cancel_at_period_end, first_paid_at
                FROM public.ezil_billing_subscriptions WHERE user_id = ${userId}::uuid ORDER BY stripe_subscription_id`),
            grants: await q(sql`SELECT subscription_id, meter, kind, amount::text AS amount, period_start, period_end, source_type, source_id
                FROM public.ezil_billing_grants WHERE user_id = ${userId}::uuid ORDER BY period_start, meter, kind, source_id`),
            planChanges: await q(sql`SELECT kind, to_sku, state FROM public.ezil_billing_plan_changes WHERE user_id = ${userId}::uuid`),
            paymentIssues: await q(sql`SELECT stripe_invoice_id FROM public.ezil_billing_payment_issues WHERE user_id = ${userId}::uuid`),
            overageInvoices: await q(sql`SELECT id FROM public.ezil_billing_overage_invoices WHERE user_id = ${userId}::uuid`),
            customers: await q(sql`SELECT stripe_customer_id FROM public.ezil_billing_customers WHERE user_id = ${userId}::uuid`),
            epochs: await q(sql`SELECT id::text AS id, size, ready_at, ended_at FROM public.ezil_billing_compute_epochs WHERE user_id = ${userId}::uuid ORDER BY ready_at`),
        };
    }
    let seq = 0;
    const event = (type: string, object: Record<string, unknown>, at: Date): StripeEventLike =>
        ({ id: `evt_lifecycle_${++seq}`, type, livemode: false, created: unix(at), data: { object } });
    const subscriptionEvent = (user: typeof buyer, type: string, at: Date) => event(type, { id: user.sub, customer: user.customer }, at);
    function invoicePaid(user: typeof buyer, invoiceId: string, at: Date) {
        const invoice = stripe.accounts.get(user.sub)!.invoices.get(invoiceId)!;
        return event('invoice.paid', { id: invoiceId, customer: user.customer, billing_reason: invoice.billingReason,
            parent: { subscription_details: { subscription: user.sub } },
            lines: { data: [{ id: invoice.lines[0]!.id, subscription: user.sub, type: 'subscription',
                period: { start: unix(invoice.periodStart!), end: unix(invoice.periodEnd!) } }] } }, at);
    }
    /** The sweep, as the cron runs it, against the fake Gateway; the account lookup is the member contract's answer. */
    async function deliver(at: Date) {
        const store = createAiCreditOutboxStore(db, GATEWAY.fundingUrl);
        return drainAiCreditOutbox({ config: GATEWAY, clock: () => at.getTime(), fetch: gateway.fetcher,
            aiCredits: { ...store, accountFor: async row => row.userId === payer.id ? payer.account : buyer.account } },
        { limit: 50, deadlineMs: at.getTime() + 60_000, report: () => {} });
    }
    async function refusal(promise: Promise<unknown>): Promise<string> {
        try {
            await promise;
        } catch (error) {
            return (error as Error).message;
        }
        throw new Error('expected a refusal');
    }

    beforeAll(async () => {
        const host = new URL(url!).hostname;
        if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`refusing a non-loopback database (${host})`);
        vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
            network.push(String(input instanceof Request ? input.url : input));
            throw new Error('premium lifecycle proof: no network');
        }));
        vi.spyOn(console, 'info').mockImplementation(() => {});
        client = postgres(url!, { max: 6, prepare: false });
        db = drizzle(client, { schema }) as unknown as Database;
        const [fresh] = await q(sql`SELECT (SELECT count(*) FROM public.ezil_billing_subscriptions)::int AS subscriptions,
            (SELECT count(*) FROM public.ezil_billing_outbox)::int AS outbox,
            to_regclass('public.ezil_premium_benefit_activations') IS NULL AS no_benefit_table`);
        if (fresh!.subscriptions !== 0 || fresh!.outbox !== 0 || fresh!.no_benefit_table !== true) {
            throw new Error('refusing a database that is not fresh: this proof commits rows');
        }
        for (const user of [buyer, payer]) {
            await q(sql`INSERT INTO auth.users (id, email, created_at) VALUES (${user.id}::uuid, ${user.email}, ${AT.created.toISOString()}::timestamptz)`);
            await createBillingStore(db).linkCustomer(user.id, user.customer);
        }
        stripe.accounts.set(buyer.sub, stripeAccount(buyer, 'standard_monthly_v3'));
        stripe.accounts.set(payer.sub, stripeAccount(payer, 'premium_monthly_v3'));
        addInvoice(stripe.accounts.get(buyer.sub)!, `in_${buyer.sub}_p1`, P1, 'subscription_create');
        addInvoice(stripe.accounts.get(payer.sub)!, `in_${payer.sub}_p1`, P1, 'subscription_create');
    });
    afterAll(async () => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        await client?.end();
    });

    it('runs on loopback only when asked to prove it (network namespace with lo alone)', () => {
        if (process.env.PREMIUM_LIFECYCLE_NETNS === '1') expect(Object.keys(networkInterfaces())).toEqual(['lo']);
    });

    it('paid Standard (switch off): invoice.paid records the period, first payment and 200 credits once; replays add nothing', async () => {
        const deps = depsFor(ENV_BASE, AT.p1);
        for (const user of [buyer, payer]) {
            expect(await processStripeEvent(subscriptionEvent(user, 'customer.subscription.created', AT.created), deps)).toBe('applied');
            const paid = invoicePaid(user, `in_${user.sub}_p1`, AT.created);
            expect(await processStripeEvent(paid, deps)).toBe('applied');
            await processStripeEvent(paid, deps);
            await processStripeEvent({ ...paid, id: `evt_lifecycle_${++seq}` }, deps);
        }
        const rows = await billingRows(buyer.id);
        expect(rows.subscriptions).toEqual([expect.objectContaining({ stripe_subscription_id: buyer.sub, status: 'active', sku: 'standard_monthly_v3' })]);
        expect(rows.subscriptions[0]!.first_paid_at).not.toBeNull();
        expect(rows.grants).toEqual([expect.objectContaining({ subscription_id: buyer.sub, meter: 'compute_std_seconds', kind: 'plan_period',
            amount: String(STANDARD.fairUseSeconds), source_type: 'invoice', source_id: `in_${buyer.sub}_p1` })]);
        expect((await outbox(buyer.id)).map(r => [r.kind, r.credits])).toEqual([['ai_grant', STANDARD.aiCredits.amount]]);
        expect((await outbox(payer.id)).map(r => [r.kind, r.credits])).toEqual([['ai_grant', PREMIUM.aiCredits.amount]]);
        // One finished 2-hour Standard session in this period: the usage a later toggle must not rewrite.
        const computer = randomUUID();
        await q(sql`INSERT INTO public.ezil_computers (id, user_id, slot) VALUES (${computer}::uuid, ${buyer.id}::uuid, 1)`);
        await q(sql`INSERT INTO public.ezil_billing_compute_epochs (user_id, computer_id, subscription_id, size, weight, ready_at, ended_at, end_reason)
            VALUES (${buyer.id}::uuid, ${computer}::uuid, ${buyer.sub}, 'std-2', 1, '2026-11-15T10:00:00Z', '2026-11-15T12:00:00Z', 'user_stop')`);
    });

    it('default off with no staging table: nothing to offer, activation unavailable; with the switch on but no table, activation still writes nothing', async () => {
        const off = depsFor(ENV_BASE, AT.p1);
        expect(premiumBenefitsActive(off.config)).toBe(false);
        await expect(callerFor(off).premiumBenefitsState()).resolves.toEqual({ state: null });
        expect(await refusal(callerFor(off).activatePremiumBenefits())).toBe('premium_benefits_unavailable');
        // Switch on before the SQL (the wrong order): the chip state reads 'eligible' from an empty read, but activation
        // reports unavailable and writes no row and no credit.
        const early = depsFor(SWITCH_ON, AT.p1);
        await expect(callerFor(early).premiumBenefitsState()).resolves.toEqual({ state: 'eligible' });
        expect(await refusal(callerFor(early).activatePremiumBenefits())).toBe('premium_benefits_unavailable');
        expect(await outbox(buyer.id)).toHaveLength(1);
        expect(stripe.refused()).toEqual([]);
    });

    it('default off with the table and a stored activation: absent, "0", "on", "true", and "1" with a live key all stay Standard', async () => {
        await db.execute(sql.raw(readFileSync(SQL_FILE, 'utf8')));
        const stored = randomUUID();
        await q(sql`INSERT INTO public.ezil_premium_benefit_activations (id, user_id, stripe_subscription_id, activated_at)
            VALUES (${stored}::uuid, ${buyer.id}::uuid, ${buyer.sub}, ${AT.created.toISOString()}::timestamptz)`);
        const before = await outbox(buyer.id);
        const variants: [string, Env][] = [
            ['absent', ENV_BASE], ['"0"', { ...ENV_BASE, BILLING_PREMIUM_BENEFITS: '0' }], ['"on"', { ...ENV_BASE, BILLING_PREMIUM_BENEFITS: 'on' }],
            ['"true"', { ...ENV_BASE, BILLING_PREMIUM_BENEFITS: 'true' }],
            ['"1" with a live key', { ...SWITCH_ON, STRIPE_SECRET: 'sk_live_premium_lifecycle', STRIPE_PUBLISHABLE_KEY: 'pk_live_premium_lifecycle' }],
        ];
        for (const [name, env] of variants) {
            const deps = depsFor(env, AT.p1);
            expect(premiumBenefitsActive(deps.config), name).toBe(false);
            await expect(callerFor(deps).premiumBenefitsState(), name).resolves.toEqual({ state: null });
            expect(await refusal(callerFor(deps).activatePremiumBenefits()), name).toBe('premium_benefits_unavailable');
            expect(await refusal(callerFor(deps).selectMachine({ size: 'cmp-8' })), name).toBe('size_not_allowed');
            expect(await allocation(deps, buyer.id), name).toMatchObject({ planId: 'standard_monthly_v3', size: 'std-2', newVolumeGiB: STANDARD.storageGiB,
                allowanceStdSeconds: STANDARD.fairUseSeconds });
        }
        const summary = await summaryOf(depsFor(ENV_BASE, AT.p1));
        expect(summary.plan.sku).toBe('standard_monthly_v3');
        expect(summary.premiumBenefits ?? null).toBeNull();
        expect(summary.actions).toMatchObject({ upgrade: true });
        expect(summary.actions.activatePremiumBenefits ?? false).toBe(false);
        expect(await outbox(buyer.id)).toEqual(before);
        expect(stripe.refused()).toEqual([]);
        await q(sql`DELETE FROM public.ezil_premium_benefit_activations WHERE id = ${stored}::uuid`);
    });

    let beforeActivation: Awaited<ReturnType<typeof billingRows>>;
    let stripeBefore: ReturnType<typeof stripe.priceState>;
    it('switch on: eligible; three racing activations store one row and queue one 800 grant, with zero Stripe requests', async () => {
        const on = depsFor(SWITCH_ON, AT.p1);
        beforeActivation = await billingRows(buyer.id);
        stripeBefore = stripe.priceState(buyer.sub);
        await expect(callerFor(on).premiumBenefitsState()).resolves.toEqual({ state: 'eligible' });
        const offer = await summaryOf(on);
        expect(offer.plan.sku).toBe('standard_monthly_v3');
        expect(offer.premiumBenefits).toMatchObject({ state: 'eligible', billingSku: 'standard_monthly_v3', priceCents: STANDARD.priceCents, currency: 'usd' });
        expect(offer.actions).toMatchObject({ upgrade: false, activatePremiumBenefits: true });

        const callsBefore = stripe.calls.length;
        const raced = await Promise.all([0, 1, 2].map(() => callerFor(depsFor(SWITCH_ON, AT.p1)).activatePremiumBenefits()));
        expect(stripe.calls.length, 'activation makes no Stripe request of any kind').toBe(callsBefore);
        expect(raced.every(r => r.state === 'active')).toBe(true);
        expect(raced.map(r => r.credits).sort()).toEqual(['duplicate', 'duplicate', 'queued']);
        expect(new Set(raced.map(r => r.activatedAt)).size).toBe(1);
        expect(await activations(buyer.id)).toEqual([expect.objectContaining({ stripe_subscription_id: buyer.sub, ended_at: null })]);
    });

    it('repeats, summaries, an invoice replay and an off/on toggle in the same period leave exactly one 200 and one 800', async () => {
        const on = depsFor(SWITCH_ON, AT.p1);
        await expect(callerFor(on).activatePremiumBenefits()).resolves.toMatchObject({ state: 'active', credits: 'duplicate' });
        await summaryOf(on);
        await summaryOf(on);
        await processStripeEvent({ ...invoicePaid(buyer, `in_${buyer.sub}_p1`, AT.created), id: `evt_lifecycle_${++seq}` }, on);
        await callerFor(depsFor(ENV_BASE, AT.p1)).premiumBenefitsState();
        await expect(callerFor(depsFor(SWITCH_ON, AT.p1)).activatePremiumBenefits()).resolves.toMatchObject({ credits: 'duplicate' });
        const key = benefitGrantEventKey({ userId: buyer.id, subscriptionId: buyer.sub, periodStart: P1.start, periodEnd: P1.end });
        const rows = (await outbox(buyer.id)).map(r => ({ kind: r.kind, credits: r.credits, benefit: r.event_key === key }));
        expect(rows.sort((a, b) => Number(a.credits) - Number(b.credits))).toEqual([
            { kind: 'ai_grant', credits: STANDARD.aiCredits.amount, benefit: false },
            { kind: 'ai_grant', credits: PREMIUM.aiCredits.amount - STANDARD.aiCredits.amount, benefit: true }]);
        expect(rows.reduce((sum, r) => sum + Number(r.credits), 0)).toBe(1000);
    });

    it('billing is unchanged, read directly: the stored subscription, grants, plan changes and invoices, and Stripe\'s price state', async () => {
        expect(await billingRows(buyer.id)).toEqual(beforeActivation);
        expect(beforeActivation.subscriptions[0]).toMatchObject({ sku: 'standard_monthly_v3' });
        expect(beforeActivation.planChanges).toEqual([]);
        expect(beforeActivation.overageInvoices).toEqual([]);
        expect(stripe.priceState(buyer.sub)).toEqual(stripeBefore);
        expect(stripeBefore).toMatchObject({ price: { lookupKey: 'ezil_standard_monthly_v3', unitAmountCents: 2000 }, discounts: [],
            pendingUpdateExpiresAt: null, scheduleId: null, sku: 'standard_monthly_v3' });
        expect(stripe.refused()).toEqual([]);
    });

    let usageWhileActive = 0;
    it('API and storage while active: Premium machines and allowance, a 100 GB new volume, the Standard price, and no paid upgrade', async () => {
        const on = depsFor(SWITCH_ON, AT.p1);
        await expect(callerFor(on).premiumBenefitsState()).resolves.toEqual({ state: 'active' });
        await expect(callerFor(on).selectMachine({ size: 'cmp-8' })).resolves.toEqual({ size: 'cmp-8', effective: 'next_open' });
        const active = await allocation(on, buyer.id);
        expect(active).toMatchObject({ planId: 'premium_monthly_v3', status: 'active', size: 'cmp-8', newVolumeGiB: PREMIUM.storageGiB,
            allowanceStdSeconds: PREMIUM.fairUseSeconds });
        expect(active.usedStdSeconds).toBeGreaterThan(0);
        usageWhileActive = active.usedStdSeconds;
        const summary = await summaryOf(on);
        expect(summary.plan.sku).toBe('premium_monthly_v3');
        expect(summary.plan.renewal).toMatchObject({ amountCents: STANDARD.priceCents });
        expect(Date.parse(summary.plan.renewal!.at)).toBe(P1.end.getTime());
        expect(summary.premiumBenefits).toMatchObject({ state: 'active', billingSku: 'standard_monthly_v3', priceCents: STANDARD.priceCents });
        expect(summary.actions).toMatchObject({ upgrade: false, activatePremiumBenefits: false });
        expect(await refusal(callerFor(on).previewUpgrade({ toSku: 'premium_monthly_v3' }))).toBe('upgrade_not_allowed');
        expect(stripe.refused()).toEqual([]);
    });

    it('the fake Gateway funds each grant once: 1,000 credits for the period; a second sweep sends nothing', async () => {
        await deliver(AT.p1);
        expect(gateway.credits(buyer.account, P1.start.toISOString())).toBe(PREMIUM.aiCredits.amount);
        expect(gateway.credits(payer.account)).toBe(PREMIUM.aiCredits.amount);
        const sent = gateway.requests.length;
        await deliver(new Date(AT.p1.getTime() + 3_600_000));
        expect(gateway.requests.length).toBe(sent);
        expect([...gateway.applied.values()].filter(e => e.accountPublicId === buyer.account).map(e => e.credits).sort()).toEqual([200, 800]);
        // Billing's "this period" bucket counts both delivered receipts: the plan's 200 and the benefit's 800.
        expect((await summaryOf(depsFor(SWITCH_ON, AT.p1))).ai.included).toMatchObject({ granted: PREMIUM.aiCredits.amount });
    });

    it('switch off mid-period: Standard at once; nothing granted, revoked or rewritten; the paid upgrade stays refused this period', async () => {
        const off = depsFor(ENV_BASE, AT.p1);
        const outboxBefore = await outbox(buyer.id);
        await expect(callerFor(off).premiumBenefitsState()).resolves.toEqual({ state: null });
        const standard = await allocation(off, buyer.id);
        expect(standard).toMatchObject({ planId: 'standard_monthly_v3', size: 'std-2', newVolumeGiB: STANDARD.storageGiB,
            allowanceStdSeconds: STANDARD.fairUseSeconds });
        expect(standard.usedStdSeconds).toBe(usageWhileActive);
        expect(await refusal(callerFor(off).selectMachine({ size: 'cmp-8' }))).toBe('size_not_allowed');
        const summary = await summaryOf(off);
        expect(summary.plan.sku).toBe('standard_monthly_v3');
        expect(summary.premiumBenefits ?? null).toBeNull();
        expect(await refusal(callerFor(off).previewUpgrade({ toSku: 'premium_monthly_v3' }))).toBe('upgrade_not_allowed');
        expect(stripe.refused()).toEqual([]);
        await deliver(AT.p1);
        expect(gateway.credits(buyer.account, P1.start.toISOString())).toBe(PREMIUM.aiCredits.amount);
        expect(await outbox(buyer.id)).toEqual(outboxBefore);
        expect(await billingRows(buyer.id)).toEqual(beforeActivation);
        expect(await activations(buyer.id)).toEqual([expect.objectContaining({ ended_at: null })]);
        // Back on in the same period: active again from the same row, still one grant.
        await expect(callerFor(depsFor(SWITCH_ON, AT.p1)).premiumBenefitsState()).resolves.toEqual({ state: 'active' });
        await expect(callerFor(depsFor(SWITCH_ON, AT.p1)).activatePremiumBenefits()).resolves.toMatchObject({ credits: 'duplicate' });
        expect(await outbox(buyer.id)).toEqual(outboxBefore);
    });

    it('renewal from local fixtures: an unpaid new period gets nothing; its paid invoice adds one 200 and one 800 under new keys', async () => {
        const a = stripe.accounts.get(buyer.sub)!;
        a.subscription.currentPeriodStart = P2.start;
        a.subscription.currentPeriodEnd = P2.end;
        addInvoice(a, `in_${buyer.sub}_p2`, P2, 'subscription_cycle');
        const due = depsFor(SWITCH_ON, AT.p2Due);
        expect(await processStripeEvent(subscriptionEvent(buyer, 'customer.subscription.updated', AT.p2Due), due)).toBe('applied');
        await expect(callerFor(due).activatePremiumBenefits()).resolves.toMatchObject({ state: 'active', credits: 'period_unpaid' });
        await summaryOf(due);
        expect(await outbox(buyer.id)).toHaveLength(2);

        const renewed = depsFor(SWITCH_ON, AT.p2);
        const paid = invoicePaid(buyer, `in_${buyer.sub}_p2`, AT.p2);
        const p2Key = benefitGrantEventKey({ userId: buyer.id, subscriptionId: buyer.sub, periodStart: P2.start, periodEnd: P2.end });
        expect(await processStripeEvent(paid, renewed)).toBe('applied');
        // The paid receipt itself queues the benefit grant (processor hook), before any Billing read or activation.
        expect((await outbox(buyer.id)).map(r => r.event_key)).toContain(p2Key);
        await processStripeEvent(paid, renewed);
        await processStripeEvent({ ...paid, id: `evt_lifecycle_${++seq}` }, renewed);
        await summaryOf(renewed);
        await expect(callerFor(renewed).activatePremiumBenefits()).resolves.toMatchObject({ credits: 'duplicate' });
        const p2 = (await outbox(buyer.id)).filter(r => String(r.entitlement).includes(P2.start.toISOString()));
        expect(p2.map(r => r.credits).sort()).toEqual([STANDARD.aiCredits.amount, PREMIUM.aiCredits.amount - STANDARD.aiCredits.amount]);
        expect(p2.find(r => r.credits === 800)!.event_key).toBe(p2Key);
        expect(await outbox(buyer.id)).toHaveLength(4);
        await deliver(AT.p2);
        expect(gateway.credits(buyer.account, P2.start.toISOString())).toBe(PREMIUM.aiCredits.amount);
        const summary = await summaryOf(renewed);
        expect(summary.ai.included).toMatchObject({ granted: PREMIUM.aiCredits.amount });
        expect(summary.plan.renewal).toMatchObject({ amountCents: STANDARD.priceCents });
        // Stripe's price state is the same; only Stripe's own period moved. The stored row keeps the Standard SKU.
        expect({ ...stripe.priceState(buyer.sub) }).toEqual(stripeBefore);
        const [row] = (await billingRows(buyer.id)).subscriptions;
        expect(row).toMatchObject({ sku: 'standard_monthly_v3', status: 'active', cancel_at_period_end: false });
        expect([Date.parse(String(row!.current_period_start)), Date.parse(String(row!.current_period_end))]).toEqual([P2.start.getTime(), P2.end.getTime()]);
        expect((await billingRows(buyer.id)).grants.map(g => [g.kind, g.amount, g.source_id])).toEqual([
            ['plan_period', String(STANDARD.fairUseSeconds), `in_${buyer.sub}_p1`], ['plan_period', String(STANDARD.fairUseSeconds), `in_${buyer.sub}_p2`]]);
        expect(stripe.refused()).toEqual([]);
    });

    it('a full refund of that period\'s Standard invoice revokes its benefit grant once (processor hook, real store)', async () => {
        const a = stripe.accounts.get(buyer.sub)!;
        a.charges.set('ch_lifecycle_p2', { id: 'ch_lifecycle_p2', customer: buyer.customer, invoiceId: `in_${buyer.sub}_p2`, paymentIntentId: null,
            refunded: true, amount: STANDARD.priceCents, amountRefunded: STANDARD.priceCents } as Awaited<ReturnType<StripeApi['retrieveCharge']>>);
        const deps = depsFor(SWITCH_ON, AT.p2Refund);
        const refunded = event('charge.refunded', { id: 'ch_lifecycle_p2', refunds: { data: [{ id: 're_lifecycle_p2' }] } }, AT.p2Refund);
        expect(await processStripeEvent(refunded, deps)).toBe('applied');
        await processStripeEvent(refunded, deps);
        await processStripeEvent({ ...refunded, id: `evt_lifecycle_${++seq}` }, deps);
        const p2 = (await outbox(buyer.id)).filter(r => String(r.entitlement).includes(P2.start.toISOString()));
        expect(p2.map(r => [r.kind, r.credits]).sort()).toEqual([['ai_grant', 200], ['ai_grant', 800], ['ai_revoke', 200], ['ai_revoke', 800]]);
        expect(stripe.refused()).toEqual([]);
    });

    it('next period with the switch off: Standard credits only, and the paid upgrade path reaches Stripe again', async () => {
        const a = stripe.accounts.get(buyer.sub)!;
        a.subscription.currentPeriodStart = P3.start;
        a.subscription.currentPeriodEnd = P3.end;
        addInvoice(a, `in_${buyer.sub}_p3`, P3, 'subscription_cycle');
        const off = depsFor(ENV_BASE, AT.p3);
        await processStripeEvent(subscriptionEvent(buyer, 'customer.subscription.updated', AT.p3), off);
        expect(await processStripeEvent(invoicePaid(buyer, `in_${buyer.sub}_p3`, AT.p3), off)).toBe('applied');
        const p3 = (await outbox(buyer.id)).filter(r => String(r.entitlement).includes(P3.start.toISOString()));
        expect(p3.map(r => [r.kind, r.credits])).toEqual([['ai_grant', STANDARD.aiCredits.amount]]);
        // Positive control for the refusal above: no benefit grant this period, so the server lets the preview go to Stripe
        // (the fake refuses it, as it refuses every Stripe write here).
        expect(await refusal(callerFor(off).previewUpgrade({ toSku: 'premium_monthly_v3' }))).not.toBe('upgrade_not_allowed');
        expect(stripe.refused()).toEqual(['previewUpgrade']);
    });

    it('a paid Premium subscriber is untouched by the switch', async () => {
        const on = depsFor(SWITCH_ON, AT.p1);
        await expect(callerFor(on, payer).premiumBenefitsState()).resolves.toEqual({ state: null });
        expect(await refusal(callerFor(on, payer).activatePremiumBenefits())).toBe('premium_benefits_not_eligible');
        const summary = await summaryOf(on, payer);
        expect(summary.plan.sku).toBe('premium_monthly_v3');
        expect(summary.premiumBenefits ?? null).toBeNull();
        expect(await activations(payer.id)).toEqual([]);
        expect((await outbox(payer.id)).map(r => r.credits)).toEqual([PREMIUM.aiCredits.amount]);
        expect(await allocation(on, payer.id)).toMatchObject({ planId: 'premium_monthly_v3', newVolumeGiB: PREMIUM.storageGiB });
        expect((await billingRows(payer.id)).subscriptions).toEqual([expect.objectContaining({ sku: 'premium_monthly_v3' })]);
    });

    it('a role without grants on the staging table gets permission denied (not "missing"): the store would throw, not stay off', async () => {
        await q(sql.raw(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pb_lifecycle_probe') THEN CREATE ROLE pb_lifecycle_probe NOLOGIN; END IF; END $$`));
        let code: string | undefined;
        try {
            await db.transaction(async tx => {
                await tx.execute(sql.raw('SET LOCAL ROLE pb_lifecycle_probe'));
                await readPremiumBenefitActivations(tx, buyer.id);
            });
        } catch (error) {
            code = pgCode(error);
        }
        expect(code).toBe('42501');
        // As the owner (how the app reads every billing table here) the same read works.
        await expect(readPremiumBenefitActivations(db, buyer.id)).resolves.toHaveLength(1);
    });

    it('nothing left the process: no fetch, no EC2 describe; Stripe saw reads only, plus the one refused preview above', () => {
        expect(network).toEqual([]);
        expect(aws.describeVolume).not.toHaveBeenCalled();
        expect(gateway.requests.every(target => target === `${GATEWAY.fundingUrl}/v1/integrations/entitlements`)).toBe(true);
        expect(stripe.refused()).toEqual(['previewUpgrade']);
        expect([...new Set(stripe.calls)].sort()).toEqual(['listProducts', 'previewRenewal', 'previewUpgrade', 'retrieveCharge', 'retrieveInvoice',
            'retrieveSubscription'].sort());
    });
});
