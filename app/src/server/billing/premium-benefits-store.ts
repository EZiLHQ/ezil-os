/**
 * Storage for Premium benefits on Standard billing (v3/premium-benefits.ts): `public.ezil_premium_benefit_activations`
 * (docs/billing/sql/premium_benefits_staging.sql.txt, applied on staging only). Every read answers "none" until the table
 * exists, so this app can deploy before the SQL and behaves exactly as before while the switch is off.
 */
import { sql } from 'drizzle-orm';
import type { OutboxInsert } from './ports';
import type { PremiumBenefitActivation } from './v3/premium-benefits';

type Executor = { execute(query: ReturnType<typeof sql>): Promise<unknown> };

const rowsOf = (result: unknown): Record<string, unknown>[] =>
    (Array.isArray(result) ? result : (result as { rows?: Record<string, unknown>[] } | null)?.rows) ?? [];

function missingRelation(error: unknown): boolean {
    for (let e = error as { code?: string; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
        if (e.code === '42P01' || e.code === '3F000') return true;
    }
    return false;
}

const date = (v: unknown): Date | null => {
    if (v === null || v === undefined) return null;
    const d = v instanceof Date ? v : new Date(String(v));
    return Number.isFinite(d.getTime()) ? d : null;
};

function toActivation(r: Record<string, unknown>): PremiumBenefitActivation | null {
    const activatedAt = date(r.activated_at);
    if (typeof r.id !== 'string' || typeof r.user_id !== 'string' || typeof r.stripe_subscription_id !== 'string' || !activatedAt) return null;
    return { id: r.id, userId: r.user_id, stripeSubscriptionId: r.stripe_subscription_id, activatedAt, endedAt: date(r.ended_at) };
}

/** Every activation of one account, newest first (at most 20). [] until the staging table exists. */
export async function readPremiumBenefitActivations(db: Executor, userId: string): Promise<PremiumBenefitActivation[]> {
    try {
        const rows = rowsOf(await db.execute(sql`SELECT id::text AS id, user_id::text AS user_id, stripe_subscription_id, activated_at, ended_at
            FROM public.ezil_premium_benefit_activations WHERE user_id = ${userId}::uuid ORDER BY activated_at DESC, id LIMIT 20`));
        return rows.map(toActivation).filter((row): row is PremiumBenefitActivation => row !== null);
    } catch (error) {
        if (missingRelation(error)) return [];
        throw error;
    }
}

/** One activation per (account, subscription): a repeat is `exists` and changes nothing. `unavailable` = no table yet. */
export async function insertPremiumBenefitActivation(db: Executor, input: { id: string; userId: string; stripeSubscriptionId: string; activatedAt: Date }): Promise<'inserted' | 'exists' | 'unavailable'> {
    try {
        const rows = rowsOf(await db.execute(sql`INSERT INTO public.ezil_premium_benefit_activations (id, user_id, stripe_subscription_id, activated_at, ended_at, end_reason)
            VALUES (${input.id}::uuid, ${input.userId}::uuid, ${input.stripeSubscriptionId}, ${input.activatedAt.toISOString()}::timestamptz, NULL, NULL)
            ON CONFLICT (user_id, stripe_subscription_id) DO NOTHING RETURNING id::text AS id`));
        return rows.length > 0 ? 'inserted' : 'exists';
    } catch (error) {
        if (missingRelation(error)) return 'unavailable';
        throw error;
    }
}

/** The AI grant outbox row with this event key (any delivery state), or null. */
export async function outboxGrantByKey(db: Executor, eventKey: string): Promise<OutboxInsert | null> {
    const rows = rowsOf(await db.execute(sql`SELECT event_key, user_id::text AS user_id, payload FROM public.ezil_billing_outbox
        WHERE event_key = ${eventKey} AND kind = 'ai_grant' LIMIT 1`));
    const row = rows[0];
    if (!row || typeof row.event_key !== 'string' || typeof row.user_id !== 'string') return null;
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) as Record<string, unknown> : row.payload as Record<string, unknown>;
    return { eventKey: row.event_key, userId: row.user_id, kind: 'ai_grant', payload };
}
