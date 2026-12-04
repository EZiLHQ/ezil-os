/**
 * `automaticImageUpdatePlanAllows`: the engine's `canBoot` plan rule, shared with Settings' update preflight. Only the
 * preflight asks for `freshStart`; the default (the engine's canBoot after a real Stop) is the gate's unchanged call.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    gate: vi.fn(),
    entitlement: { status: 'active', provider: 'aws', planId: 'premium_monthly_v3', grantPending: false } as Record<string, unknown> | null,
    tier: 'std-2' as string,
}));
const NOW = new Date('2026-12-04T00:00:00Z');
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => ({ now: () => NOW }) }));
vi.mock('@/server/billing/v2/compute-access', () => ({ billingV2EntitlementReader: () => ({}), gateComputerStart: h.gate }));
vi.mock('./tier', async original => ({
    ...await original<Record<string, unknown>>(),
    resolveEntitlement: async () => h.entitlement,
    tierForEntitlement: () => h.tier,
}));
vi.mock('./aws-config', async original => ({
    ...await original<Record<string, unknown>>(),
    instanceTypeForTier: (tier: string) => (tier === 'std-2' ? 'm6i.large' : 'm6i.xlarge'),
}));

import { automaticImageUpdatePlanAllows } from './aws-auto-update';

const C = '22222222-2222-4222-8222-222222222222';
const U = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
    h.gate.mockReset().mockResolvedValue({ allowed: true });
    h.entitlement = { status: 'active', provider: 'aws', planId: 'premium_monthly_v3', grantPending: false };
    h.tier = 'std-2';
});

describe('automaticImageUpdatePlanAllows', () => {
    it('the default is the gate\'s unchanged call (no freshStart key at all)', async () => {
        expect(await automaticImageUpdatePlanAllows(C, U, 'm6i.large')).toBe(true);
        expect(h.gate).toHaveBeenCalledOnce();
        expect(Object.keys(h.gate.mock.calls[0]![0] as object)).not.toContain('freshStart');
    });

    it('the update preflight decides the next start (freshStart) and follows its refusal', async () => {
        h.gate.mockResolvedValue({ allowed: false, reason: 'allowance_exhausted' });
        expect(await automaticImageUpdatePlanAllows(C, U, 'm6i.large', { freshStart: true })).toBe(false);
        expect(h.gate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ computerId: C, userId: U, kind: 'aws-ec2',
            instanceType: 'm6i.large', now: NOW, freshStart: true }));
    });

    it('a pending grant, the free tier, or another machine type refuses before the gate', async () => {
        h.entitlement = { ...h.entitlement, grantPending: true };
        expect(await automaticImageUpdatePlanAllows(C, U, 'm6i.large', { freshStart: true })).toBe(false);
        h.entitlement = { ...h.entitlement, grantPending: false };
        expect(await automaticImageUpdatePlanAllows(C, U, 'm6i.xlarge', { freshStart: true })).toBe(false);
        h.tier = 'free';
        expect(await automaticImageUpdatePlanAllows(C, U, 'm6i.large', { freshStart: true })).toBe(false);
        expect(h.gate).not.toHaveBeenCalled();
    });
});
