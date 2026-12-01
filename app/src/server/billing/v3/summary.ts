import type { StripeAiPack } from '../stripe/packs';
import { aiPackCheckoutEligible, CUSTOM_TOPUP, storageCapBytes } from '../catalog';
import { checkoutAvailable } from '../config';
import { latestStorageTotal, storageState } from '../meters';
import { SIZES, type ComputeEpoch, type SizeCode, type Window } from '../v2/contract';
import { buildSummaryV2 } from '../v2/summary';
import { rateWindow } from '../v2/rating';
import { epochSeconds, isoSeconds } from '../v2/time';
import { fairUseStatusOf, HOLD_SIZE } from './admission';
import { UNMETERED_PAID_PLAN_IDS } from '../../lib/compute/paid-compute-policy';
import { operatorGrantedSubscription, planFromSubscriptions, publicOffers, type ResolvedPlanV3 } from './catalog';
import {
    CATALOG_V3, CATALOG_V3_VERSION, type AiAccountV3, type AiGrantKindV3, type BillingSummaryV3, type ComputerReverseMoveV3, type ComputeStandingV3, type SellableSkuV3,
} from './contract';
import { deriveStanding, effectiveAccessFor, paidAccess } from './standing';
import { withoutAccessOverrides, type AccessRow } from './effective-access';
import { fairUseAllowance, renewalGrantPending } from './funding';
export { fairUseAllowance, renewalGrantPending, GRANT_PENDING_SECONDS } from './funding';
import { issuedByOf } from './operator-access';
import {
    reverseHoldOpenable, reverseMoveView, reverseMoveVisible, reverseTryAgainForbidden, type ReverseMovePlacementView,
} from '../../lib/compute/provider-reverse';
import { REVERSE_MOVE_HOLDING, type ComputeReverseMove } from '../../lib/compute/provider-reverse-store';
import { parseAiBenefitEntitlement, parseAiUpgradeEntitlement } from '../ai-credits';
import { benefitEligibility, BENEFIT_ACCESS_SKU, BENEFIT_BILLING_SKU } from './premium-benefits';
import { parseTrialEntitlement, TRIAL_SKU } from './trial';
import { neverPaidTrial } from './standing';
import { aiMicroBalanceState, type AiGatewayGrant, type AiOpenHold } from '../ai-balance';
import type { AiCreditReceipt } from '../ai-credit-outbox';
import { creditNumber } from '../ai-read';

const iso = (date: Date) => isoSeconds(epochSeconds(date));

/**
 * Round 5 D1: whole credits granted to an account that is not enrolled yet: stored grant receipts the
 * Gateway has not acknowledged, that have not expired and whose delivery has not failed terminally.
 * null when nothing waits or receipts are unreadable.
 */
export function waitingCredits(receipts: readonly AiCreditReceipt[] | null, now: Date): { credits: number } | null {
    const credits = (receipts ?? []).reduce((sum, receipt) => receipt.deliveredAt === null && !receipt.failed
        && Date.parse(receipt.expiresAt) > now.getTime() ? sum + receipt.credits : sum, 0);
    return credits > 0 ? { credits } : null;
}
const sellable = (sku: string | null): sku is SellableSkuV3 => sku === 'standard_monthly_v3' || sku === 'premium_monthly_v3';

/** Standard seconds, using v2's validated epoch weights and session bounds. */
export function usedSecondsInWindow(epochs: readonly (ComputeEpoch & { deadlineAt?: string | null })[], window: Window, now: Date,
    bounds: { sessionMaxSeconds?: number | null; allowanceStdSeconds?: number } = {}): number {
    return rateWindow({ ...bounds, epochs: epochs.map(epoch => ({ ...epoch,
        endedAt: isoSeconds(Math.min(epochSeconds(epoch.endedAt ?? iso(now)), epochSeconds(now),
            bounds.sessionMaxSeconds === null || epoch.deadlineAt == null ? Infinity : epochSeconds(epoch.deadlineAt))),
    })), window, now: iso(now) }).stdSeconds;
}

/**
 * Round 6 review (dunning into the hold): the plan the COMPUTER runs under. A paid subscription without paid
 * access (grace over, raw unpaid, never paid; STANDING-CONTRACT) runs the computer as Free, with Free's
 * calendar month, session cap and allowance, exactly as the start gate does (compute-access.ts
 * loadComputeBillingState). The plan block still names the subscription and its payment issue.
 */
export function computePlanV3(plan: ResolvedPlanV3, standing: ComputeStandingV3,
    input: Parameters<typeof planFromSubscriptions>[0]): ResolvedPlanV3 {
    if (plan.sku !== 'standard_monthly_v3' && plan.sku !== 'premium_monthly_v3') return plan;
    return paidAccess(standing) ? plan : planFromSubscriptions({ ...input, subs: [] });
}

type AiBucket = 'included' | 'previous' | 'purchased' | 'starter';
const PERIOD_ROOT = /^ezil-os:v1:(standard_monthly_v3|premium_monthly_v3):([^:]+):(\d{4}-\d{2}-\d{2}T[\d:.]+Z)$/;
const MICRO = BigInt(1_000_000);

/** Which bucket a stored receipt funds, relative to the plan's current paid period. */
function receiptBucket(entitlementId: string, plan: ResolvedPlanV3): { bucket: AiBucket; planPeriodSku?: string } {
    if (entitlementId.startsWith('ezil-os:v1:free-once:')) return { bucket: 'starter' };
    if (entitlementId.startsWith('ezil-os:v1:topup:')) return { bucket: 'purchased' };
    const start = Date.parse(plan.window.start), end = Date.parse(plan.window.end);
    const inWindow = (at: number) => plan.subscriptionId !== null && at >= start && at < end;
    const upgrade = parseAiUpgradeEntitlement(entitlementId);
    if (upgrade) return { bucket: upgrade.subscriptionId === plan.subscriptionId && inWindow(upgrade.effectiveAt.getTime()) ? 'included' : 'previous' };
    // Premium benefits: this period's plan credits only while the benefit lifts the plan; otherwise kept credits, never
    // counted as a 200-credit plan's allowance.
    const benefit = parseAiBenefitEntitlement(entitlementId);
    if (benefit) return { bucket: plan.benefit && benefit.subscriptionId === plan.subscriptionId && inWindow(benefit.periodStart.getTime()) ? 'included' : 'previous' };
    // The trial's own root funds the trial window as that period's plan credits (it is the period during the trial).
    const trial = parseTrialEntitlement(entitlementId);
    if (trial) return trial.subscriptionId === plan.subscriptionId && inWindow(trial.trialStart.getTime())
        ? { bucket: 'included', planPeriodSku: TRIAL_SKU } : { bucket: 'previous' };
    const period = PERIOD_ROOT.exec(entitlementId);
    return period && period[2] === plan.subscriptionId && inWindow(Date.parse(period[3]!))
        ? { bucket: 'included', planPeriodSku: period[1] } : { bucket: 'previous' };
}

const credits = (micro: bigint) => creditNumber(micro.toString());
const sum = (grants: readonly AiGatewayGrant[] | undefined, field: 'creditsMicro' | 'remainingMicro') =>
    (grants ?? []).reduce((total, g) => total + BigInt(g[field]), BigInt(0));

/**
 * The Gateway `grants[]` carries no entitlement id, so a live grant is matched to the stored receipt
 * with the same expiry and amount. An operator grant (`source` 'admin') is never an OS receipt.
 * Live grants match first; a receipt left over may then match a revoked or expired grant, which
 * accounts for it as dead: it funds no bucket, and its receipt no longer reads as unmatched.
 * `known` false: delivered receipts match nothing (a unit change, or the plan's grant missing).
 */
function matchAiGrants(plan: ResolvedPlanV3, input: readonly AiCreditReceipt[] | null, gatewayGrants: readonly AiGatewayGrant[] | null) {
    const receipts = (input ?? []).map(receipt => ({ ...receipt, ...receiptBucket(receipt.entitlementId, plan) }));
    const matched = new Map<AiBucket, AiGatewayGrant[]>(), bucketOf = new Map<AiGatewayGrant, AiBucket>();
    const dead = new Set<AiBucket>();
    const unused = [...receipts];
    const take = (grant: AiGatewayGrant) => {
        const i = unused.findIndex(r => Date.parse(r.expiresAt) === Date.parse(grant.expiresAt) && BigInt(r.credits) * MICRO === BigInt(grant.creditsMicro));
        return i < 0 ? null : unused.splice(i, 1)[0]!;
    };
    const fromOs = (gatewayGrants ?? []).filter(grant => grant.source !== 'admin');
    for (const grant of fromOs.filter(g => g.live)) {
        const receipt = take(grant);
        if (!receipt) continue;
        matched.set(receipt.bucket, [...matched.get(receipt.bucket) ?? [], grant]);
        bucketOf.set(grant, receipt.bucket);
    }
    for (const grant of fromOs.filter(g => !g.live)) {
        const receipt = take(grant);
        if (receipt) dead.add(receipt.bucket);
    }
    const current = receipts.filter(r => r.bucket === 'included');
    // Matching assumes the Gateway stores credits × 10^6 and the sent expiry. If delivered receipts
    // match nothing, live or dead (a unit change, or the plan's grant missing), report unknown, never "0 of 0".
    const delivered = (list: typeof receipts) => list.some(r => r.deliveredAt !== null);
    const known = gatewayGrants !== null && !(delivered(receipts) && matched.size === 0 && dead.size === 0)
        && !(delivered(current) && !matched.has('included') && !dead.has('included'));
    return { receipts, current, matched, bucketOf, known };
}

/**
 * Round 3 D2/D4: split the Gateway balance into the plan's credits for THIS period,
 * purchased and starter credits (`matchAiGrants`); an unmatched grant (earlier periods
 * still inside their 3-day tail, legacy or manual grants) counts in `balance` only.
 * The low/exhausted state never mixes buckets. `ai.account` carries the whole total.
 */
export function aiCreditBuckets(input: { plan: ResolvedPlanV3; receipts: readonly AiCreditReceipt[] | null;
    gatewayGrants: readonly AiGatewayGrant[] | null; balanceMicro: string | null }): Pick<BillingSummaryV3['ai'],
    'state' | 'included' | 'purchased' | 'starter' | 'previous' | 'pendingFromRenewal'> {
    const { plan } = input;
    const paid = plan.sku === 'standard_monthly_v3' || plan.sku === 'premium_monthly_v3';
    const { current, matched, known } = matchAiGrants(plan, input.receipts, input.gatewayGrants);
    const includedGrantedMicro = known ? sum(matched.get('included'), 'creditsMicro')
        : current.filter(r => r.deliveredAt !== null).reduce((total, r) => total + BigInt(r.credits) * MICRO, BigInt(0));
    const included = paid ? { granted: credits(includedGrantedMicro) ?? 0,
        remaining: known ? credits(sum(matched.get('included'), 'remainingMicro')) : null, periodEnd: plan.window.end } : null;
    const live = (bucket: AiBucket) => (matched.get(bucket) ?? []).filter(g => BigInt(g.remainingMicro) > BigInt(0));
    const purchased = known && live('purchased').length ? { remaining: credits(sum(live('purchased'), 'remainingMicro')) ?? 0,
        expiresAt: live('purchased').map(g => g.expiresAt).sort()[0]! } : null;
    const starter = known && live('starter').length ? { remaining: credits(sum(live('starter'), 'remainingMicro')) ?? 0 } : null;
    // Round 6 (R1-10/R4-05): an earlier period's or plan's grants (kept after a cancel until they expire), named
    // so "763 left" on Free can say where 663 of them came from and when they go. Earliest expiry, like purchased.
    const earlier = live('previous').sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    const previous = known && earlier.length ? { remaining: credits(sum(earlier, 'remainingMicro')) ?? 0, expiresAt: earlier[0]!.expiresAt } : null;
    // Premium benefits: the period's renewal receipt is the billed Standard one (the benefit's own grant follows it).
    const pendingFromRenewal = paid && input.receipts !== null && plan.renewsAt !== null
        && !current.some(r => r.planPeriodSku === (plan.benefit?.billingSku ?? plan.sku)) ? { credits: plan.offer.aiCredits.amount, at: plan.renewsAt } : null;
    // Paid plans judge THIS period's credits; Free judges its starter grant. Unknown → v1 total-vs-catalog rule.
    const basis = paid ? matched.get('included') : plan.sku === 'free_v3' ? matched.get('starter') : undefined;
    const basisGranted = sum(basis, 'creditsMicro');
    let state: BillingSummaryV3['ai']['state'];
    if (input.balanceMicro === null) state = 'unavailable';
    else if (BigInt(input.balanceMicro) === BigInt(0)) state = 'exhausted';
    else if (known && basisGranted > BigInt(0)) state = sum(basis, 'remainingMicro') * BigInt(10) <= basisGranted ? 'low' : 'ok';
    else state = aiMicroBalanceState(input.balanceMicro, includedGrantedMicro > BigInt(0) ? Number(includedGrantedMicro / MICRO)
        : plan.sku === 'legacy' ? 0 : plan.offer.aiCredits.amount);
    return { state, included, purchased, starter, previous, pendingFromRenewal };
}

const KIND: Record<AiBucket, AiGrantKindV3> = { included: 'plan', purchased: 'purchased', starter: 'starter', previous: 'previous' };
/** A grant counts as possibly live this long after its `revoked_at` (the revoking transaction's start, not its commit). */
const REVOKE_MARGIN_MS = 5 * 60_000;
/** Postgres keeps microseconds; the wire keeps milliseconds. */
const EXPIRY_MARGIN_MS = 1_000;

/**
 * Settled credits on the live grants, only when this read proves it. The Gateway ledger (0001 `ledger`,
 * `grant_balances`, `balance()`, `settle_locked`; 0021 absorptions): a grant's `remaining_micro` is the sum of
 * its rows, grant (+) hold (−) hold_release (+) debit (−) revoke (− at revocation only); settlement releases
 * every hold slice and debits the cost, and `overrun` rows carry no grant. So over the live grants
 * total − remaining = settled debits + the open hold slices on them, exactly. `held_micro` is Σ `hold_micro`
 * of ALL open requests, which is the open slices on live grants only when no open slice sits on a grant
 * that has since expired or been revoked, and no open request was platform-absorbed (slices released, still
 * 'pending'). Proven here: no open request at all, or every open request visible on the usage page, none
 * absorbed, and each reserved after every non-live grant had died (a slice is placed only on a live grant).
 */
function provenUsedMicro(total: bigint, remaining: bigint, held: bigint, grants: readonly AiGatewayGrant[],
    openHolds: readonly AiOpenHold[] | null | undefined): bigint | null {
    const used = total - remaining - held;
    if (used < BigInt(0)) return null;
    // Every open request holds something (`requests.hold_micro > 0`): none open, no slice anywhere.
    if (held === BigInt(0)) return used;
    if (!openHolds || openHolds.reduce((all, hold) => all + BigInt(hold.heldMicro), BigInt(0)) !== held) return null;
    const deaths = grants.filter(g => !g.live).map(g => g.revokedAt === 'unknown' ? Infinity : Math.min(
        Date.parse(g.expiresAt) + EXPIRY_MARGIN_MS, g.revokedAt ? Date.parse(g.revokedAt) + REVOKE_MARGIN_MS : Infinity));
    return openHolds.every(hold => deaths.every(death => death < Date.parse(hold.at))) ? used : null;
}

/**
 * The identity's credits (`AiAccountV3`) from `/v1/me/balance`: the total is every live grant, whatever its
 * source; receipt matching only labels grants. Exact microcredit strings; nothing is rounded or invented.
 */
export function aiAccountV3(input: { plan: ResolvedPlanV3; receipts: readonly AiCreditReceipt[] | null;
    gatewayGrants: readonly AiGatewayGrant[] | null; balanceMicro: string | null; heldMicro?: string | null;
    gatewayState?: AiAccountV3['state'] | null; openHolds?: readonly AiOpenHold[] | null; userId?: string | null; now: Date }): AiAccountV3 {
    const { plan } = input;
    const remaining = input.balanceMicro === null ? null : BigInt(input.balanceMicro);
    const held = input.heldMicro == null ? null : BigInt(input.heldMicro);
    const live = (input.gatewayGrants ?? []).filter(grant => grant.live);
    // `available_micro` is Σ `remaining_micro` of the live grants (which never goes below 0): anything else is an inconsistent read.
    const consistent = remaining !== null && input.gatewayGrants !== null && sum(live, 'remainingMicro') === remaining;
    const total = consistent ? sum(live, 'creditsMicro') : null;
    const { bucketOf, known } = matchAiGrants(plan, input.receipts, input.gatewayGrants);
    const used = total !== null && remaining !== null && held !== null ? provenUsedMicro(total, remaining, held, input.gatewayGrants!, input.openHolds) : null;
    return {
        userId: input.userId ?? null,
        state: remaining === null ? 'unavailable' : input.gatewayState ?? (remaining === BigInt(0) ? 'exhausted' : 'ok'),
        asOf: iso(input.now),
        totalMicro: total?.toString() ?? null, remainingMicro: remaining?.toString() ?? null, heldMicro: held?.toString() ?? null,
        usedMicro: used?.toString() ?? null,
        // The catalog allowance is a label only; it is never a numerator or a denominator.
        planBaselineMicro: plan.sku === 'legacy' ? null : (BigInt(plan.offer.aiCredits.amount) * MICRO).toString(),
        labelled: consistent && input.receipts !== null && known,
        grants: consistent ? [...live].sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt)).map(grant => ({
            kind: grant.source === 'admin' ? 'added' as const : KIND[bucketOf.get(grant)!] ?? 'added',
            creditsMicro: grant.creditsMicro, remainingMicro: grant.remainingMicro, expiresAt: grant.expiresAt })) : [],
    };
}

const GIB = BigInt(1024) ** BigInt(3);

/** A live computer and its provider, as the router's placement read lists it (billing.ts `UserPlacement.computers`). */
export interface DiskComputer { computerId: string; provider: string | null }

/**
 * Round 5 D3: the disk shown when the computer's volume cannot be read (no AWS placement yet, AWS off,
 * a read error or timeout): the smallest paid new-volume size, so the figure never overclaims.
 */
export const DISK_FALLBACK_GIB = 50;

/** A volume size the summary may show: a whole, positive EBS size (the intent schema's bound); anything else is unreadable. */
function readableVolumeGiB(volumeGiB: number | null | undefined): number | null {
    return typeof volumeGiB === 'number' && Number.isInteger(volumeGiB) && volumeGiB >= 1 && volumeGiB <= 16384 ? volumeGiB : null;
}

/**
 * Round 5 D3: used space in GiB (bytes / 1024^3, one decimal), the unit of the GiB cap, so a full
 * 50 GiB disk reads 50 rather than 53.7 decimal GB. null when there is no valid measurement.
 */
export function usedGiBOf(usedBytes: bigint | string | null | undefined): number | null {
    let bytes: bigint;
    try {
        if (usedBytes === null || usedBytes === undefined || usedBytes === '') return null;
        bytes = typeof usedBytes === 'bigint' ? usedBytes : BigInt(usedBytes);
    } catch {
        return null;
    }
    if (bytes < BigInt(0)) return null;
    // Tenths of a GiB in integer math first: exact for any size, then one rounding step.
    const tenths = (bytes * BigInt(10) * BigInt(2) + GIB) / (GIB * BigInt(2));
    return Number(tenths) / 10;
}

/**
 * The real disk (round 3 D10, round 5 D3). AWS plans have one data volume per computer and a switch
 * keeps it, so the cap is that volume's REAL size (`volumeGiB`, read by the caller from EC2), never a
 * per-configuration table; unreadable falls back to `DISK_FALLBACK_GIB`. Free/Cloudflare has no
 * provisioned figure, so no cap is invented. Only legacy v1/v2 plans keep the v1 constant.
 *
 * The legacy meter is the per-user "Saved storage" allowance: every computer's latest sample, deleted
 * ones included until purged (CONTRACT.md §3.2). A v3 disk is one computer's disk, so it counts only
 * what can be on it: the samples of the user's LIVE computers (`liveComputers`, the router's placement
 * read) of the disk's kind, aws-ec2 ones on an AWS volume and the others (Cloudflare, or no placement
 * row yet) on a Cloudflare disk. A deleted computer's retained volume is on no disk the user can reach,
 * so it never fills this one. Omitted `liveComputers` (callers that read no placement) counts every sample.
 */
export function storageDisk<S extends { computerId: string; bytes: bigint; measuredAt: Date }>(plan: ResolvedPlanV3, size: SizeCode, storage: readonly S[],
    largeStorageEnabled: boolean, volumeGiB?: number | null, liveComputers?: readonly DiskComputer[]):
    { provisionedGiB: number | null; usedBytes: bigint | null; capBytes: bigint | null; state: BillingSummaryV3['storage']['state'];
        /** The samples this meter counted, for any per-sample detail shown beside it (billing.usage `storage.samples`). */
        counted: readonly S[] } {
    // Unmeasured is `unavailable` ("not measured yet"), never the `ok` of a zero nobody measured.
    const meter = (usedBytes: bigint | null, cap: bigint) => {
        if (usedBytes === null) return 'unavailable' as const;
        const state = storageState(usedBytes, cap);
        return state === 'over_cap' ? 'exhausted' as const : state;
    };
    if (plan.sku === 'legacy') {
        const { usedBytes } = latestStorageTotal(storage);
        const cap = storageCapBytes(plan.family === 'free' ? 'free' : 'pro', largeStorageEnabled);
        return { provisionedGiB: null, usedBytes, capBytes: cap, state: meter(usedBytes, cap), counted: storage };
    }
    const aws = SIZES[size].provider === 'aws';
    const onDisk = liveComputers === undefined ? null : new Set(liveComputers
        .filter(computer => (computer.provider === 'aws-ec2') === aws).map(computer => computer.computerId.toLowerCase()));
    const counted = onDisk === null ? storage : storage.filter(sample => onDisk.has(sample.computerId.toLowerCase()));
    const { usedBytes } = latestStorageTotal(counted);
    const provisionedGiB = aws ? readableVolumeGiB(volumeGiB) ?? DISK_FALLBACK_GIB : null;
    const capBytes = provisionedGiB === null ? null : BigInt(provisionedGiB) * GIB;
    return { provisionedGiB, usedBytes, capBytes, state: capBytes === null ? 'unavailable' : meter(usedBytes, capBytes), counted };
}

/**
 * Phase B (docs/compute/REVERSE-MOVE-CONTRACT.md §6.1.1): the move computer's reads, made by the router (billing.ts). Pure
 * here: no store, no placement query and no clock (visibility is the row's DB-clock age).
 */
export interface ReverseMoveSummaryInput {
    /** `reverseMovesTablePresent`: false (production today) → no move, no action. */
    tablePresent: boolean;
    /** The move computer's newest row (null: none). */
    row: ComputeReverseMove | null;
    /** The move computer's placement (instanceType: for `holdOpenable`). */
    placement: ReverseMovePlacementView | null;
    /** aws-config.ts: AWS computers enabled, and the admission kill switch (as `computer.move.start` reads them). */
    awsEnabled: boolean;
    killSwitchOn: boolean;
    /** §5.9.1: never an open-triggered move. */
    founderOwned: boolean;
}

/**
 * §6.1 / §6.1.1 derived fields. Omitted input → no key at all (today's output). `move` stays null for old shells.
 * - `reverseMove`: the newest row while it holds, or for 24 h on the DB clock after it ended.
 * - `moveOnOpen`: held here (files_on_aws on this aws-ec2 placement), **[r7 fixer]** the D16 hold can open it (`holdOpenable`:
 *   the trigger never fires for a held-closed computer), no row holds, the newest row is not a failure, not founder-owned, AWS
 *   on and the kill switch off. It picks the pre-move card's copy only; the trigger re-checks.
 * - `moveAvailable`: held here, AWS on, the kill switch off, and the newest row's failure does not forbid Try again.
 */
export function reverseMoveFields(input: ReverseMoveSummaryInput | undefined, standing: ComputeStandingV3):
    { reverseMove?: ComputerReverseMoveV3 | null; moveOnOpen?: boolean; moveAvailable?: boolean } {
    if (!input) return {};
    if (!input.tablePresent) return { reverseMove: null, moveOnOpen: false, moveAvailable: false };
    const { row, placement } = input;
    const held = standing === 'files_on_aws' && placement?.provider === 'aws-ec2';
    const live = input.awsEnabled && !input.killSwitchOn;
    const holding = !!row && REVERSE_MOVE_HOLDING.includes(row.state);
    const failed = row?.state === 'failed_reopened' || row?.state === 'failed_needs_operator';
    return {
        reverseMove: row && reverseMoveVisible(row) ? reverseMoveView(row, placement) : null,
        moveOnOpen: held && reverseHoldOpenable(placement) === true && live && !holding && !failed && !input.founderOwned,
        moveAvailable: held && live && !reverseTryAgainForbidden(row, placement),
    };
}

/**
 * Standard trial status for the plan's subscription, from stored Stripe state only. Converted trials (a positive paid
 * period granted) show nothing: they are ordinary Standard. The first charge's amount is Stripe's renewal preview when
 * it reads, else the catalog price the checkout was refused without.
 */
export function trialBlock(sub: (Parameters<typeof neverPaidTrial>[0] & { status: string; cancelAtPeriodEnd: boolean;
    trialStart?: Date | null }) | undefined, sku: string, paymentIssue: boolean, renewal: BillingSummaryV3['plan']['renewal'] | null,
now: Date): BillingSummaryV3['plan']['trial'] | undefined {
    if (!sub || sku !== TRIAL_SKU || !neverPaidTrial(sub) || !sub.trialEnd || !Number.isFinite(sub.trialEnd.getTime())) return undefined;
    const endsAt = iso(sub.trialEnd);
    const startedAt = sub.trialStart && Number.isFinite(sub.trialStart.getTime()) ? iso(sub.trialStart) : null;
    const amountCents = renewal?.amountCents ?? CATALOG_V3[TRIAL_SKU].priceCents;
    const base = { startedAt, endsAt, amountCents, currency: 'usd' as const };
    if (sub.status === 'past_due' || sub.status === 'unpaid' || (paymentIssue && now >= sub.trialEnd)) {
        return { ...base, state: 'payment_failed', firstChargeAt: endsAt };
    }
    // Ended but not paid yet (standing.ts ends trial access at the exact end): say so, never "active".
    if (now >= sub.trialEnd) return sub.status === 'active' || sub.status === 'trialing'
        ? { ...base, state: 'payment_pending', firstChargeAt: endsAt } : undefined;
    if (sub.status !== 'trialing') return undefined;
    return sub.cancelAtPeriodEnd ? { ...base, state: 'ending', firstChargeAt: null } : { ...base, state: 'trialing', firstChargeAt: endsAt };
}

/**
 * `ai.enrollment`, `ai.waiting`, `ai.account` and `ai.delivering` exactly as `buildSummaryV3` derives them, from the same
 * plan, for `billing.aiAccount`: the Usage poll's balance read, which needs no compute, Stripe or catalog input.
 */
export function aiAccountSummaryV3(input: { subs: Input['subs']; userCreatedAt: Input['userCreatedAt']; paymentIssues: Input['paymentIssues'];
    operatorGrants?: readonly AccessRow[]; enrollment: BillingSummaryV3['ai']['enrollment']; now: Date;
    ai: NonNullable<Parameters<typeof buildSummaryV3>[0]['ai']> }): Pick<BillingSummaryV3['ai'], 'enrollment' | 'waiting' | 'delivering'> & { account: AiAccountV3 } {
    // The summary's AI plan (`buildSummaryV3` aiPlan): explicit overrides decide compute only, never AI credits; Premium
    // benefits lift the plan's credits too, so they read the lifted plan.
    const access = effectiveAccessFor({ subscriptions: input.subs, paymentIssues: input.paymentIssues, grants: input.operatorGrants, now: input.now });
    const base = access.source === 'benefit' ? access : effectiveAccessFor({ subscriptions: input.subs, paymentIssues: input.paymentIssues,
        grants: withoutAccessOverrides(input.operatorGrants), now: input.now });
    const plan = planFromSubscriptions({ subs: input.subs, now: input.now, userCreatedAt: input.userCreatedAt, operator: base.row });
    const enrolled = input.enrollment === 'enrolled';
    const delivering = enrolled ? waitingCredits(input.ai.receipts, input.now) : null;
    return { enrollment: input.enrollment, waiting: enrolled ? null : waitingCredits(input.ai.receipts, input.now),
        account: aiAccountV3({ plan, ...input.ai, now: input.now }), ...(delivering ? { delivering } : {}) };
}
type Input = Parameters<typeof buildSummaryV2>[0];

/**
 * The `premiumBenefits` block (premium-benefits.ts): `active` while the benefit decides access (in grace too, where a new
 * activation is refused), `eligible` when activation would succeed now, else null (no key). Stripe-only facts throughout.
 */
function premiumBenefitsBlock(args: { input: Input & { operatorGrants?: readonly AccessRow[] }; benefit: boolean;
    operator: AccessRow | null; override: boolean; paymentIssue: boolean; planChange: boolean }): NonNullable<BillingSummaryV3['premiumBenefits']> | null {
    const { input } = args;
    const stripePlan = planFromSubscriptions({ subs: input.subs, now: input.now, userCreatedAt: input.userCreatedAt, operator: null });
    const stripe = deriveStanding({ subscriptions: input.subs, paymentIssues: input.paymentIssues, placementProvider: null, now: input.now });
    const priced = { billingSku: BENEFIT_BILLING_SKU, priceCents: CATALOG_V3[BENEFIT_BILLING_SKU].priceCents, currency: 'usd' as const,
        aiCredits: CATALOG_V3[BENEFIT_ACCESS_SKU].aiCredits.amount };
    if (args.benefit && args.operator) return { state: 'active', activatedAt: iso(args.operator.startsAt), ...priced };
    const eligibility = benefitEligibility({ enabled: true, stripePlan,
        subscription: input.subs.find(sub => sub.stripeSubscriptionId === stripePlan.subscriptionId),
        paymentIssue: args.paymentIssue, openPlanChange: args.planChange, overrideLive: args.override,
        stripePaidAccess: paidAccess(stripe.standing), activations: [] });
    return eligibility.ok ? { state: 'eligible', activatedAt: null, ...priced } : null;
}

export function buildSummaryV3(input: Parameters<typeof buildSummaryV2>[0] & {
    /** Next invoice preview for this subscription, including discounts/tax/credits. Null when unavailable. */
    renewal?: BillingSummaryV3['plan']['renewal'];
    packs?: readonly StripeAiPack[];
    stripeAvailable?: boolean;
    /**
     * Round 3: the Gateway balance and stored receipts; omitted = balance filled by the caller (v1 shape).
     * `heldMicro`, `gatewayState`, `openHolds` and `userId` (optional) feed `ai.account`.
     */
    ai?: { receipts: readonly AiCreditReceipt[] | null; gatewayGrants: readonly AiGatewayGrant[] | null; balanceMicro: string | null;
        heldMicro?: string | null; gatewayState?: AiAccountV3['state'] | null; openHolds?: readonly AiOpenHold[] | null; userId?: string | null };
    /** Round 4: any aws-ec2 placement among the user's live computers; null/omitted = none or unreadable. */
    placementProvider?: 'aws-ec2' | 'cloudflare' | null;
    /**
     * Round 5 D1: whether the account can receive AI credits (from the Works member lookup and the
     * stored EZiL ID subject, never the Gateway) and the EZiL ID sign-in link (null when EZiL ID
     * sign-in is off). Omitted = `enrolled`, no link (the W0 default).
     */
    enrollment?: { state: BillingSummaryV3['ai']['enrollment']; ezilIdUrl: string | null };
    /** Round 5 D3: the computer's real data-volume size in GiB (EC2 describeVolume); null/omitted = unreadable (fallback 50). */
    volumeGiB?: number | null;
    /** Round 6 (R4-02): the metered size of the user's AWS computer as placed; null/omitted = none, unreadable or mixed. */
    awsSize?: SizeCode | null;
    /** The user's live computers (`storageDisk`): the disk meter counts only their samples; omitted = every sample. */
    liveComputers?: readonly DiskComputer[];
    /** Phase B (§6.1.1): the move computer's reverse row and placement; omitted = today's output exactly (no new key). */
    reverseMove?: ReverseMoveSummaryInput;
    /** Product entitlements v1: the account's operator assignments; omitted = none (Stripe or Free, as before). */
    operatorGrants?: readonly AccessRow[];
    /** Standard trial: the router's eligibility for this viewer (server facts); omitted = no offer key. */
    trialOffer?: BillingSummaryV3['trialOffer'];
    /** Premium benefits: the staging switch (`store.premiumBenefitsActive`); omitted/false = no `premiumBenefits` key. */
    premiumBenefits?: boolean;
}): BillingSummaryV3 {
    const access = effectiveAccessFor({ subscriptions: input.subs, paymentIssues: input.paymentIssues, grants: input.operatorGrants, now: input.now });
    const operator = access.row;
    const override = access.source === 'override';
    const benefit = access.source === 'benefit';
    const plan = planFromSubscriptions({ ...input, operator });
    // An explicit override decides compute only. AI credits, the Stripe cancel and the portal keep reading the plan as it
    // was before overrides (Stripe paid access, else an ordinary grant, else Free), so a payer under an override still
    // manages its subscription and a grant-only account stays without the portal; the same plan when no override is live.
    // Premium benefits likewise leave every Stripe action on the Stripe plan, but lift the AI credits with the access.
    const baseOperator = override || benefit ? effectiveAccessFor({ subscriptions: input.subs, paymentIssues: input.paymentIssues,
        grants: withoutAccessOverrides(input.operatorGrants), now: input.now }).row : operator;
    const basePlan = override || benefit ? planFromSubscriptions({ ...input, operator: baseOperator }) : plan;
    const aiPlan = benefit ? plan : basePlan;
    const standing = deriveStanding({ subscriptions: input.subs, paymentIssues: input.paymentIssues,
        placementProvider: input.placementProvider ?? null, now: input.now, operator });
    const legacy = plan.sku === 'legacy' ? buildSummaryV2(input) : null;
    const changes = input.planChanges.filter(change => change.subscriptionId === plan.subscriptionId);
    const upgrade = changes.find(change => change.kind === 'upgrade' && sellable(change.toSku)
        && ['pending', 'requires_action', 'payment_failed'].includes(change.state));
    const downgrade = changes.find(change => change.kind === 'downgrade' && sellable(change.toSku) && change.state === 'scheduled');
    const pendingUpgrade = upgrade && sellable(upgrade.toSku) ? { toSku: upgrade.toSku,
        expiresAt: upgrade.expiresAt ? iso(upgrade.expiresAt) : plan.window.end, hostedInvoiceUrl: upgrade.hostedInvoiceUrl } : null;
    const scheduledChange = downgrade && sellable(downgrade.toSku) ? { toSku: downgrade.toSku,
        effectiveAt: downgrade.effectiveAt ? iso(downgrade.effectiveAt) : plan.window.end } : null;
    // A failed pending upgrade leaves the already-paid Standard period usable.
    const issues = input.paymentIssues.filter(issue => issue.subscriptionId === plan.subscriptionId
        && issue.resolvedAt === null && issue.issue !== 'voided' && issue.invoiceKind === 'subscription');
    const paymentIssue = issues.some(issue => issue.issue === 'requires_action') ? 'requires_action'
        : issues.length || plan.status === 'past_due' || plan.status === 'incomplete' ? 'payment_failed' : null;
    // Round 6 review: after a dunning cancel the computer runs as Free (window, session cap, allowance).
    const rated = computePlanV3(plan, standing.standing, input);
    const allowance = legacy?.compute.allowanceStdSeconds ?? fairUseAllowance(rated, input.grants, { grace: standing.standing === 'grace' });
    const bounds = { sessionMaxSeconds: rated.sessionMaxSeconds, allowanceStdSeconds: allowance };
    const usedSeconds = legacy?.compute.usedStdSeconds ?? usedSecondsInWindow(input.epochs, rated.window, input.now, bounds);
    // Round 4 D16: under the hold the computer that opens is the held AWS computer at HOLD_SIZE, not the
    // Free offer's Cloudflare size, so Billing agrees with the Computer and System tabs (2 vCPU / 8 GB).
    const size = legacy ? SIZES[legacy.compute.selectedSize] : rated.sku === 'legacy' ? SIZES[rated.offer.defaultSize]
        : standing.standing === 'files_on_aws' ? SIZES[HOLD_SIZE]
        : SIZES[input.sizePreference !== null && rated.offer.machineChoice.includes(input.sizePreference)
            ? input.sizePreference : rated.offer.size];
    // Paid compute policy v1: a paid-access Standard/Premium computer with this period's grant, its renewal grace, or a
    // renewal grant still landing (as compute-access.ts paidComputeUnmeteredState) has no hours cutoff: no fair-use pause,
    // and its session ends only at the six-hour session cap (never at a stored fair-use deadline).
    const unmetered = !legacy && UNMETERED_PAID_PLAN_IDS.includes(rated.sku)
        && (allowance > 0 || renewalGrantPending(plan, standing.standing, input.grants, input.now));
    const latest = input.epochs.filter(epoch => epoch.endedAt === null && epochSeconds(epoch.readyAt) <= epochSeconds(input.now))
        .sort((a, b) => Date.parse(b.readyAt) - Date.parse(a.readyAt))[0];
    // Recompute uncapped deadlines from period usage before this epoch. Old paid
    // epochs may still carry a 2/6-hour session deadline; it is no longer a limit.
    const priorUsage = latest && rated.sessionMaxSeconds === null ? usedSecondsInWindow(
        input.epochs.filter(epoch => epoch.id !== latest.id), rated.window, new Date(latest.readyAt), bounds) : 0;
    const fairDeadline = unmetered ? Infinity : latest && rated.sessionMaxSeconds === null
        ? allowance <= priorUsage ? epochSeconds(input.now)
            : Math.max(epochSeconds(latest.readyAt, 'ceil'), epochSeconds(rated.window.start))
                + Math.floor((allowance - priorUsage) / latest.weight)
        : latest ? epochSeconds(input.now) + Math.floor(Math.max(0, allowance - usedSeconds) / latest.weight) : Infinity;
    const activeBound = latest ? Math.min(
        epochSeconds(latest.readyAt, 'ceil') + (rated.sessionMaxSeconds ?? Infinity),
        unmetered || rated.sessionMaxSeconds === null || latest.deadlineAt == null ? Infinity : epochSeconds(latest.deadlineAt),
        fairDeadline,
    ) : Infinity;
    const activeDeadline = legacy ? legacy.compute.session.activeDeadline : Number.isFinite(activeBound) ? isoSeconds(activeBound) : null;
    const disk = storageDisk(rated, size.code, input.storage, input.config.largeStorageEnabled, input.volumeGiB, input.liveComputers);
    const enabled = checkoutAvailable(input.config) && input.stripeAvailable !== false;
    // Promotion review: an operator-granted plan has no Stripe subscription, so no Stripe-backed action applies to it.
    const stripeActions = enabled && !operatorGrantedSubscription(basePlan.subscriptionId);
    const trial = operator ? undefined : trialBlock(input.subs.find(sub => sub.stripeSubscriptionId === plan.subscriptionId), plan.sku,
        paymentIssue !== null, input.renewal ?? null, input.now);
    const enrollment = input.enrollment?.state ?? 'enrolled';
    // Undelivered receipts of an enrolled account are on their way (the outbox drain), not parked.
    const delivering = enrollment === 'enrolled' ? waitingCredits(input.ai?.receipts ?? null, input.now) : null;
    // Premium benefits (staging switch): offered to a paying Standard subscriber, `active` while the benefit decides access.
    const benefitBlock = input.premiumBenefits === true ? premiumBenefitsBlock({ input, benefit, operator, override,
        paymentIssue: paymentIssue !== null, planChange: pendingUpgrade !== null || scheduledChange !== null }) : null;
    return {
        enabled: true, version: 3,
        plan: { sku: plan.sku, name: plan.sku === 'legacy' ? plan.offer.family === 'pro_legacy' ? 'Pro (legacy)'
            : plan.offer.family === 'compute' ? 'Compute (legacy)' : 'Standard (legacy)' : plan.offer.name,
        status: pendingUpgrade && plan.planActive ? 'upgrade_pending' : plan.status,
        renewal: plan.renewsAt !== null ? input.renewal ?? null : null, cancelsAt: plan.cancelsAt,
        scheduledChange, pendingUpgrade, paymentIssue, graceEndsAt: standing.graceEndsAt, planEndsAt: standing.planEndsAt,
        // Product entitlements v1: assigned by an EZiL operator, not paid (no renewal, no Stripe actions); key absent otherwise.
        // Premium benefits are not an assignment: their own `premiumBenefits` key says so.
        ...(operator && !benefit ? { access: { source: 'operator' as const, ref: operator.ref, endsAt: operator.endsAt === null ? null : iso(operator.endsAt),
            untilRevoked: operator.endsAt === null, issuedBy: issuedByOf(operator), ...(override ? { override: true as const } : {}) } } : {}),
        ...(trial ? { trial } : {}) },
        computer: { size: size.code, vcpu: size.vcpu, memoryGiB: size.memoryGiB, sessionMaxSeconds: rated.sessionMaxSeconds,
            opening: rated.sku === 'legacy' ? 'standard' : rated.offer.opening, activeDeadline,
            machineChoice: (rated.sku === 'legacy' ? [size.code] : rated.offer.machineChoice).map(code => ({
                size: code, vcpu: SIZES[code].vcpu, memoryGiB: SIZES[code].memoryGiB, weight: SIZES[code].weight, arch: 'x86_64' as const,
                // D3 + the W0 pin: no per-configuration disk figure until a grow path exists (a switch keeps
                // the computer's volume); the plan disk is on the plan card (offer storageGiB) only.
                diskGiB: null })),
            disk: { provisionedGiB: disk.provisionedGiB, usedBytes: disk.usedBytes?.toString() ?? null, growsOnSwitch: false },
            standing: standing.standing, filesOn: standing.filesOn, heldSince: standing.heldSince, move: null,
            // Round 6 (R4-02): the placed AWS size, so Billing and Usage can say a held 4/8 vCPU computer stays closed.
            awsSize: input.awsSize && SIZES[input.awsSize]?.provider === 'aws'
                ? { size: input.awsSize, vcpu: SIZES[input.awsSize].vcpu, memoryGiB: SIZES[input.awsSize].memoryGiB } : null,
            // Phase B (§6.1): the move rides its own key; `move` above stays null so an old shell never renders it.
            ...reverseMoveFields(input.reverseMove, standing.standing) },
        // Balance is filled from the AI Gateway by the caller; legacy plans grant nothing new.
        // An operator grant includes no AI credits (product entitlements v1: credits are never granted with access); an
        // explicit override changes no credits, so they are the base plan's.
        ai: { grant: aiPlan.sku === 'legacy' || baseOperator ? { amount: 0, per: 'period' } : { ...aiPlan.offer.aiCredits },
            balance: null, state: 'unavailable',
            enrollment, waiting: enrollment === 'enrolled' ? null : waitingCredits(input.ai?.receipts ?? null, input.now),
            ...(delivering ? { delivering } : {}),
            ...(input.ai ? { ...aiCreditBuckets({ plan: aiPlan, ...input.ai }), balance: creditNumber(input.ai.balanceMicro),
                account: aiAccountV3({ plan: aiPlan, ...input.ai, now: input.now }) } : {}) },
        fairUse: { status: unmetered ? 'ok' : fairUseStatusOf({ usedSeconds, fairUseSeconds: allowance }), resetsAt: rated.window.end,
            ...(unmetered ? { policy: 'unmetered' as const } : {}) },
        // Free has no provisioned disk: capBytes '0' with 'unavailable' (the pinned wire type is a string).
        // No sample yet: usedBytes null with 'unavailable', never a measured-looking '0'.
        storage: { usedBytes: disk.usedBytes?.toString() ?? null, capBytes: (disk.capBytes ?? BigInt(0)).toString(), state: disk.state },
        // Round 5 D1: credits bought before enrollment would only wait, so top-up needs a Gateway member.
        // Under an explicit override no purchase changes access (checkout, upgrade and downgrade stay off, and createCheckout
        // refuses); the account's own subscription keeps its cancel and portal.
        actions: { checkout: enabled && plan.family === 'free' && !override, topup: enabled && enrollment === 'enrolled',
            // A trial is not upgraded: its $0 proration would turn a free Standard month into a free Premium one.
            // Premium benefits: an eligible or active subscriber is offered the no-charge activation instead (the router still
            // serves the paid upgrade to an eligible caller; it refuses it once the benefit applies).
            upgrade: stripeActions && !operator && !trial && !benefitBlock && plan.sku === 'standard_monthly_v3' && plan.status === 'active' && !pendingUpgrade && !scheduledChange && !paymentIssue,
            downgrade: stripeActions && !operator && plan.sku === 'premium_monthly_v3' && plan.status === 'active' && !pendingUpgrade && !scheduledChange && !paymentIssue,
            // payment_pending keeps the supported cancel (cancelAtPeriodEnd): it stops renewals; the first charge already
            // being collected is not voided, and clients say so (paused access, no "stays active").
            cancel: stripeActions && basePlan.subscriptionId !== null && basePlan.planActive && !pendingUpgrade,
            portal: stripeActions && !baseOperator && input.hasCustomer,
            ezilId: enrollment === 'needs_ezil_id' ? input.enrollment?.ezilIdUrl ?? null : null,
            ...(benefitBlock ? { activatePremiumBenefits: benefitBlock.state === 'eligible' } : {}) },
        ...(benefitBlock ? { premiumBenefits: benefitBlock } : {}),
        // Round 6 (R1-06): the Free offer says the hours this account gets on Free (legacy 8 h today).
        ...(input.trialOffer !== undefined && enabled && plan.family === 'free' && !override ? { trialOffer: input.trialOffer } : {}),
        catalog: { version: CATALOG_V3_VERSION, offers: publicOffers({ legacyFree: plan.legacyFree }),
            packs: (input.packs ?? []).filter(aiPackCheckoutEligible).map(({ sku, aiCredits, creditCents, discountPercent, totalCents }) => ({
                sku, aiCredits, creditCents, discountPercent, totalCents, currency: 'usd' })),
            customTopup: { ...CUSTOM_TOPUP } },
    };
}
