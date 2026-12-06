/**
 * The automatic image update rollout classification (`automaticImageUpdateRollout`) and the gate the engine dispatches on
 * (`automaticImageUpdateOffered`, a view of the same classification so Settings' status and dispatch cannot drift).
 * `paused` is said only when staging, the opt-in and the cohort all hold and admission alone is closed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    staging: true,
    cohort: true,
    admission: { enabled: true, killSwitch: false } as { enabled: boolean; killSwitch?: boolean },
}));
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => ({}) }));
vi.mock('@/server/billing/v2/compute-access', () => ({ billingV2EntitlementReader: () => ({}), gateComputerStart: vi.fn() }));
vi.mock('./aws-config', async original => ({
    ...await original<Record<string, unknown>>(),
    readAwsEnrollUrl: () => (h.staging ? 'https://os-staging.ezil.work/api/compute/aws/enroll' : 'https://os.ezil.work/api/compute/aws/enroll'),
    automaticImageUpdateCohortIncludes: () => h.cohort,
    readAwsAdmissionConfig: () => h.admission,
}));

import { automaticImageUpdateOffered, automaticImageUpdateRollout } from './aws-auto-update';

const C = '22222222-2222-4222-8222-222222222222';
const both = () => [automaticImageUpdateRollout(C), automaticImageUpdateOffered(C)];

beforeEach(() => {
    vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
    h.staging = true; h.cohort = true; h.admission = { enabled: true, killSwitch: false };
});

describe('rollout classification (one source for dispatch and status)', () => {
    it('everything open: offered', () => {
        expect(both()).toEqual(['offered', true]);
    });

    it('a valid enabled admission config with its kill switch on, staging/opt-in/cohort holding: paused, never offered', () => {
        h.admission = { enabled: true, killSwitch: true };
        expect(both()).toEqual(['paused', false]);
    });

    it('AWS disabled or a malformed admission config is never a known pause: not_offered', () => {
        for (const reason of ['aws_disabled', 'aws_config_invalid'] as const) {
            h.admission = { enabled: false, reason } as typeof h.admission;
            expect(both()).toEqual(['not_offered', false]);
        }
    });

    it('not staging, not opted in, or outside the cohort: not_offered (whatever admission says)', () => {
        for (const close of [() => { h.staging = false; }, () => { vi.stubEnv('EZIL_AWS_AUTO_REBASE', '0'); }, () => { h.cohort = false; }]) {
            for (const admission of [{ enabled: true, killSwitch: false }, { enabled: true, killSwitch: true }]) {
                h.staging = true; h.cohort = true; vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1'); h.admission = admission;
                close();
                expect(both()).toEqual(['not_offered', false]);
            }
        }
    });
});
