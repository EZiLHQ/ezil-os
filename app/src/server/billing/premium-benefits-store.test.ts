import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { createBillingStore } from './store';

/** A fake executor: the operator table answers one ordinary grant, the activation table one row (or a missing relation). */
function fakeDb(options: { table?: boolean } = {}) {
    const sqls: string[] = [];
    const execute = vi.fn(async (query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query.queryChunks ?? query);
        sqls.push(text);
        if (text.includes('ezil_operator_entitlements')) {
            return [{ ref: 'osg-00000000-0000-4000-8000-0000000000aa', revision: 1, user_id: '11111111-1111-4111-8111-111111111111',
                account_public_id: '10000000-0000-4000-8000-0000000000a1', sku: 'standard_monthly_v3', starts_at: '2026-11-01T00:00:00Z',
                ends_at: null, ended_at: null, issued_by: null, access_override: null }];
        }
        if (text.includes('ezil_premium_benefit_activations')) {
            if (options.table === false) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
            if (text.includes('INSERT')) return [{ id: '22222222-2222-4222-8222-222222222222' }];
            return [{ id: '22222222-2222-4222-8222-222222222222', user_id: '11111111-1111-4111-8111-111111111111',
                stripe_subscription_id: 'sub_standard', activated_at: '2026-12-01T10:00:00Z', ended_at: null }];
        }
        return [];
    });
    return { db: { execute } as never, sqls };
}
const USER = '11111111-1111-4111-8111-111111111111';

describe('billing store: Premium benefits ride only with the switch', () => {
    it('switch off (default): operator rows only; the activation table is never read or written', async () => {
        const { db, sqls } = fakeDb();
        const store = createBillingStore(db);
        expect(store.premiumBenefitsActive).toBe(false);
        expect((await store.operatorEntitlementsFor!(USER)).map(row => row.benefit)).toEqual([undefined]);
        expect(await store.premiumBenefitActivationsFor!(USER)).toEqual([]);
        expect(await store.activatePremiumBenefits!({ id: 'x', userId: USER, stripeSubscriptionId: 'sub_standard', activatedAt: new Date() })).toBe('unavailable');
        expect(sqls.some(text => text.includes('ezil_premium_benefit_activations'))).toBe(false);
    });

    it('switch on: the activation rides as a benefit row (never an operator grant); insert is idempotent SQL', async () => {
        const { db, sqls } = fakeDb();
        const store = createBillingStore(db, { premiumBenefits: true });
        const rows = await store.operatorEntitlementsFor!(USER);
        expect(rows).toHaveLength(2);
        expect(rows[1]).toMatchObject({ sku: 'premium_monthly_v3', accessOverride: true, benefit: { stripeSubscriptionId: 'sub_standard' } });
        expect(await store.activatePremiumBenefits!({ id: '22222222-2222-4222-8222-222222222222', userId: USER, stripeSubscriptionId: 'sub_standard',
            activatedAt: new Date('2026-12-01T10:00:00Z') })).toBe('inserted');
        expect(sqls.find(text => text.includes('INSERT'))).toMatch(/ON CONFLICT \(user_id, stripe_subscription_id\) DO NOTHING/);
    });

    it('before the staging SQL is applied: no rows, activation unavailable (never an error)', async () => {
        const { db } = fakeDb({ table: false });
        const store = createBillingStore(db, { premiumBenefits: true });
        expect(await store.operatorEntitlementsFor!(USER)).toHaveLength(1);
        expect(await store.activatePremiumBenefits!({ id: 'x', userId: USER, stripeSubscriptionId: 'sub_standard', activatedAt: new Date() })).toBe('unavailable');
    });
});
